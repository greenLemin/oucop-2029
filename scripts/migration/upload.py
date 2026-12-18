import json,subprocess,hashlib,concurrent.futures,tempfile,pathlib,time
root=pathlib.Path("outputs/migrate")
def upload(d):
    key="course-pdfs/"+d["r2_key"]
    marker=root/d["sha256"]
    if marker.exists() and marker.read_text()==key:return
    with tempfile.TemporaryDirectory() as tmp:
        for i in range(4):
            try:
                for action,file in [('put',d['source']),('get',tmp+'/pdf')]:
                    subprocess.run(['node','node_modules/wrangler/bin/wrangler.js','r2','object',action,key,'--file',file,'--remote']+(['--content-type','application/pdf'] if action=='put' else []),check=True,stdout=subprocess.DEVNULL,timeout=150)
                assert hashlib.sha256(pathlib.Path(file).read_bytes()).hexdigest()==d['sha256']
                marker.write_text(key)
                print(key,flush=True)
                return
            except Exception:
                if i==3:raise
                time.sleep(2**i)
docs=json.loads((root/'docs.json').read_text())
upload(docs[0])
with concurrent.futures.ThreadPoolExecutor(5) as pool:list(pool.map(upload,docs[1:]))
