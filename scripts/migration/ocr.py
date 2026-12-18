import pymupdf,json,subprocess,concurrent.futures,os
root='outputs/migrate/'
docs={(d['course'],d['id']):d['source'] for d in json.load(open(root+'docs.json'))}
pages=json.load(open(root+'pages.json'))
def run(i):
 p=pages[i]
 with pymupdf.open(docs[p['course'],p['documentId']]) as pdf:
  pic=pdf[p['page']-1].get_pixmap(dpi=160)
  if not p['text'].strip():open(root+str(i)+'.png','wb').write(pic.tobytes())
  result=subprocess.check_output(['tesseract','stdin','stdout','-l','eng'],input=pic.tobytes(),stderr=subprocess.DEVNULL).decode().strip()
  if len(result)>len(p['text'])+12:open(root+str(i)+'.txt','w').write(result)
os.environ['OMP_THREAD_LIMIT']='1'
with concurrent.futures.ThreadPoolExecutor(4) as pool:list(pool.map(run,[i for i,p in enumerate(pages) if len(p['text'].strip())<65]))
