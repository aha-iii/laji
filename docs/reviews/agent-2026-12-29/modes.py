import os,sys,json,tempfile,time,subprocess,threading,statistics,math,pathlib,http.server,shutil
binary=pathlib.Path("target/release/laji").resolve()
stats=[]
class Local(http.server.BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def do_POST(self):
  b=self.rfile.read(int(self.headers['Content-Length']))
  d=json.loads(b)
  stats.append((round((time.perf_counter()-start)*1000,2),len(b),len(d.get("tools",[])),len(d.get("messages",[])),b.count(b"FIXTURE_")))
  self.send_response(200)
  self.send_header("Content-Type","text/event-stream")
  self.end_headers()
  for delta,reason in [({"role":"assistant","content":"OK"},None),({},"stop")]:
   msg={"id":"chatcmpl-test","object":"chat.completion.chunk","model":"local-test","choices":[{"index":0,"delta":delta,"finish_reason":reason}]}
   self.wfile.write(("data: "+json.dumps(msg)+"\n\n").encode())
  self.wfile.write(b"data: [DONE]\n\n")
server=http.server.ThreadingHTTPServer(("127.0.0.1",0), Local)
threading.Thread(target=server.serve_forever,daemon=True).start()
with tempfile.TemporaryDirectory() as tmp:
 root=pathlib.Path(tmp)
 env=dict(PATH=os.environ['PATH'],HOME=tmp,LAJI_CONFIG_DIR=tmp,LAJI_DATA_DIR=tmp+'/db',LAJI_API_KEY='local-test',TMPDIR=tmp,LANG='en_US.UTF-8')
 (root/'config.toml').write_text('[model]\nprovider="openai_compatible"\nmodel_id="local-test"\nbase_url="http://127.0.0.1:%d/v1"\n[memory]\nextract_llm_enabled=false\n[model.cache]\nenabled=false\n'%server.server_port)
 w=root/'fixture'
 w.mkdir()
 (w/'example.py').write_text(''.join('FIXTURE_%04d = %d\n'%(i,i) for i in range(1200)))
 for label,cmd in [('chat',['--chat']),('readonly',['--read-only']),('attachment',['--read-only','--file','example.py']),('default',[])]:
  samples=[]
  for i in range(int(sys.argv[1] if len(sys.argv)>1 else 20)+1):
   stats.clear()
   start=time.perf_counter()
   r=subprocess.run([binary,'run',*cmd,'Reply OK only.'],cwd=w,env=env,stdin=subprocess.DEVNULL,capture_output=True,timeout=12)
   if r.returncode or len(stats)!=1 or b'OK' not in r.stdout+r.stderr:
    print(r.returncode,stats,r.stdout[:300],r.stderr[-800:]);sys.exit(1)
   if i: samples.append([round((time.perf_counter()-start)*1000,2),*stats[0]])
  print(label,[(round(statistics.median(a),2),sorted(a)[math.ceil(len(a)*.95)-1]) for a in zip(*samples)],flush=True)
