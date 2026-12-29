"""Local loopback mock only. Run from Laji workspace root with Python 3."""
import http.server,json,math,os,pathlib,shutil,statistics,subprocess,sys,tempfile,threading,time

class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_POST(self):
        body=self.rfile.read(int(self.headers["Content-Length"]))
        data=json.loads(body)
        tools=data.get("tools",[])
        log.append([round(1000*(time.perf_counter()-start),2),len(body),len(tools),
                    len(json.dumps(tools,separators=(",",":"),ensure_ascii=False).encode())])
        self.send_response(200)
        self.send_header("Content-Type","text/event-stream")
        self.end_headers()
        if self.path.endswith("/responses"):
            item=dict(type="message",id="msg_1",role="assistant",status="completed",
                      content=[dict(type="output_text",text="OK",annotations=[])])
            for event in [
                dict(type="response.created",response=dict(id="resp_1",status="in_progress")),
                dict(type="response.output_item.added",output_index=0,item=dict(item,status="in_progress",content=[])),
                dict(type="response.output_text.delta",item_id="msg_1",output_index=0,content_index=0,delta="OK"),
                dict(type="response.output_item.done",output_index=0,item=item),
                dict(type="response.completed",response=dict(id="resp_1",status="completed",output=[item]))]:
                self.wfile.write(("event: "+event["type"]+"\ndata: "+json.dumps(event)+"\n\n").encode())
        else:
            for delta,reason in [({"role":"assistant","content":"OK"},None),({},"stop")]:
                event=dict(id="chatcmpl-test",object="chat.completion.chunk",model="local-test",
                           choices=[dict(index=0,delta=delta,finish_reason=reason)])
                self.wfile.write(("data: "+json.dumps(event)+"\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")

srv=http.server.ThreadingHTTPServer(("127.0.0.1",0), Mock)
threading.Thread(target=srv.serve_forever,daemon=True).start()
n=int(sys.argv[1]) if len(sys.argv)>1 else 20
with tempfile.TemporaryDirectory() as tmp:
    root=pathlib.Path(tmp)
    env=dict(PATH=os.environ['PATH'],HOME=tmp,LAJI_CONFIG_DIR=tmp,LAJI_DATA_DIR=tmp+'/db',
             CODEX_HOME=tmp+'/codex',LAJI_API_KEY='local-test',TMPDIR=tmp,LANG='en_US.UTF-8')
    w=root/'fixture'
    w.mkdir()
    (w/'example.py').write_text(''.join('FIXTURE_%04d = %d\n'%(i,i) for i in range(1200)))
    codex=root/'codex'
    codex.mkdir()
    url=f"http://127.0.0.1:{srv.server_port}/v1"
    (codex/'config.toml').write_text(f'model="local-test"\nmodel_provider="mock"\n[model_providers.mock]\nname="Mock"\nbase_url="{url}"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n[analytics]\nenabled=false\n')
    (root/'config.toml').write_text(f'[model]\nprovider="openai_compatible"\nmodel_id="local-test"\nbase_url="{url}"\n[memory]\nextract_llm_enabled=false\n[model.cache]\nenabled=false\n')
    commands={'laji':[str(pathlib.Path('target/release/laji').resolve()),'run','--read-only'],
              'codex':[sys.argv[2] if len(sys.argv)>2 else shutil.which('codex'),'exec','--ephemeral','--skip-git-repo-check','--sandbox','read-only']}
    samples={k:[] for k in commands}
    for i in range(n+1):
        for name in list(commands)[::1 if i%2==0 else -1]:
            if len(sys.argv)>2:
                env['LAJI_DATA_DIR']=str(root/f'db-{i}')
                fresh=root/f'codex-{i}'
                fresh.mkdir(exist_ok=True)
                shutil.copyfile(codex/'config.toml',fresh/'config.toml')
                env['CODEX_HOME']=str(fresh)
            log=[]
            start=time.perf_counter()
            r=subprocess.run([*commands[name],'Reply OK only.'],cwd=w,env=env,stdin=subprocess.DEVNULL,
                             capture_output=True,timeout=20)
            elapsed=round(1000*(time.perf_counter()-start),2)
            if r.returncode or len(log)!=1 or b'OK' not in r.stdout:
                sys.exit(str((name,r.returncode,log,r.stdout[:120],r.stderr[-650:])))
            if i:
                samples[name].append([elapsed,*log[0]])
    print('P50/P95: wall ms, time to mock body ms, body bytes, tool count, tools bytes')
    for name,series in samples.items():
        print(name,[(round(statistics.median(a),2),sorted(a)[math.ceil(len(a)*.95)-1]) for a in zip(*series)])
    print(json.dumps(samples))
