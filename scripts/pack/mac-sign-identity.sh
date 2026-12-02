#!/bin/bash
# Create (or reuse) the fixed self-signed code-signing identity used for mac builds.
#
# Why a fixed identity: Squirrel.Mac validates a downloaded update against the
# designated requirement of the *currently running* app. Ad-hoc signatures put the
# build's CDHash into that requirement, so every subsequent build fails validation
# ("代码未能满足指定的代码要求" in ShipIt logs) and the update can never install. A
# stable certificate keeps the requirement at `identifier + certificate leaf`, which
# holds across versions and CPU architectures.
#
# Usage:
#   bash scripts/pack/mac-sign-identity.sh
#
# It writes, under ~/laji-certs:
#   laji-selfsigned.{key,crt,p12}   the identity (private key: keep the backup safe)
#   pass.txt                        p12 password (0600)
#   sign.keychain-db + keychain-pass.txt   dedicated keychain so ssh builds can sign
#                                           without the login keychain unlocked
# and drops "Laji-签名证书-安装.command" on the Desktop. macOS refuses to mark a
# self-signed cert trusted from a non-GUI session, so that script has to be
# double-clicked once in the desktop session before the first signed build.
#
# Losing the private key means a new certificate, which changes the requirement and
# breaks updates for everyone on the old one: back up laji-selfsigned.p12 + pass.txt.
set -euo pipefail
CERTDIR="$HOME/laji-certs"
mkdir -p "$CERTDIR"
cd "$CERTDIR"

CN="${LAJI_SIGN_IDENTITY:-Laji Agent Self-Signed}"
KC="$CERTDIR/sign.keychain-db"

if [ ! -f laji-selfsigned.crt ] || [ ! -f laji-selfsigned.key ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 \
    -keyout laji-selfsigned.key -out laji-selfsigned.crt -days 3650 \
    -subj "/CN=$CN/O=Nerve/C=CN" \
    -addext "keyUsage=critical,digitalSignature" \
    -addext "extendedKeyUsage=critical,codeSigning" \
    -addext "basicConstraints=critical,CA:false" >/dev/null 2>&1
  echo "generated $CERTDIR/laji-selfsigned.crt"
fi
[ -f pass.txt ] || openssl rand -hex 16 > pass.txt
[ -f keychain-pass.txt ] || openssl rand -hex 16 > keychain-pass.txt
chmod 600 pass.txt keychain-pass.txt laji-selfsigned.key
if [ ! -f laji-selfsigned.p12 ]; then
  openssl pkcs12 -export -inkey laji-selfsigned.key -in laji-selfsigned.crt \
    -out laji-selfsigned.p12 -passout "pass:$(cat pass.txt)" -name "$CN" >/dev/null 2>&1
fi

cat > "$HOME/Desktop/Laji-签名证书-安装.command" <<'CMD'
#!/bin/bash
set -u
CERTDIR="$HOME/laji-certs"
KC="$CERTDIR/sign.keychain-db"
CN="Laji Agent Self-Signed"
cd "$CERTDIR" || exit 1
PASS="$(cat pass.txt)"
KPASS="$(cat keychain-pass.txt)"

echo "=============================================="
echo " Laji 代码签名证书安装"
echo "=============================================="

echo
echo "== 1/5 创建专用签名钥匙串（不占用登录钥匙串）"
if [ -f "$KC" ]; then
  echo "   已存在，复用"
else
  security create-keychain -p "$KPASS" "$KC" && echo "   已创建 $KC"
fi
security set-keychain-settings -lut 21600 "$KC" 2>/dev/null
security unlock-keychain -p "$KPASS" "$KC" && echo "   已解锁"

echo "== 2/5 导入证书与私钥"
security import laji-selfsigned.p12 -k "$KC" -P "$PASS" -T /usr/bin/codesign -A 2>&1 | sed 's/^/   /'
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KPASS" "$KC" >/dev/null 2>&1 \
  && echo "   codesign 已获授权（无需再弹窗）"

echo "== 3/5 加入钥匙串搜索列表"
CUR="$HOME/Library/Keychains/login.keychain-db"
security list-keychains -d user -s "$KC" "$CUR" && echo "   ok"

echo "== 4/5 设为信任（弹出授权框请输入密码并点「始终允许」）"
if security add-trusted-cert -r trustRoot -k "$KC" laji-selfsigned.crt 2>/dev/null; then
  echo "   已设为信任根"
else
  echo "   自动授权被拒，需要手动点一次："
  echo "   钥匙串访问 → 系统/登录 → 证书 → \"$CN\" → 双击 → 信任 → 使用此证书时: 始终信任"
  open -a "Keychain Access" "$CERTDIR/laji-selfsigned.crt" 2>/dev/null
fi

echo
echo "== 5/5 最终检查（必须显示 1 valid identity）"
security find-identity -v -p codesigning "$KC"
echo
echo "如果显示 1 valid identity，说明签名链路就绪，可以关闭窗口。"
read -n 1 -p "按任意键关闭..."
CMD
chmod +x "$HOME/Desktop/Laji-签名证书-安装.command"

echo "cert: $(openssl x509 -in laji-selfsigned.crt -noout -subject -enddate | tr '\n' ' ')"
echo "installer: $HOME/Desktop/Laji-签名证书-安装.command"
