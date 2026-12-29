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
  names=[t["function"]["name"] for t in d.get("tools",[])]
  if len(stats)==1: print("tools",label, len(names), [n for n in names if any(x in n for x in ("read_file","run_terminal","write_file","patch"))], "compact serialized tool bytes",len(json.dumps(d["tools"],separators=(",",":"),ensure_ascii=False).encode()), flush=True)
  if len(stats)>1: print("last tool",str(d["messages"][-1])[:260],flush=True)
  if len(stats)==2: (w/"example.py").write_text("LATEST_VERSION = 9999999999\n")
  if len(stats)<=2 and label!="chat":
   tool=next(n for n in names if n.endswith("read_file"))
   delta0={"role":"assistant","tool_calls":[{"index":0,"id":"call_"+str(len(stats)),"type":"function","function":{"name":tool,"arguments":json.dumps({"path":"example.py"})}}]}
   reason0="tool_calls"
  else: delta0={"role":"assistant","content":"OK"};reason0="stop"
  for delta,reason in [(delta0,None),({},reason0)]:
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
 for label,cmd in [('chat',['--chat']),('readonly',['--read-only']),('cache_off',['--read-only'])]:
  (w/'example.py').write_text("OLD_VERSION = 1\n")
  if label=='cache_off':
   with (root/'config.toml').open('a') as f:f.write('\n[runtime]\nsession_tool_cache=false\n')
  stats.clear()
  start=time.perf_counter()
  r=subprocess.run([binary,'run',*cmd,'Read example.py twice, then reply OK.'],cwd=w,env=env,stdin=subprocess.DEVNULL,capture_output=True,timeout=15)
  print(r.returncode,stats,r.stdout[:250],r.stderr[-350:])
