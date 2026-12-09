import cv2,numpy as np,glob,sys
tag=sys.argv[1]
W,H=1280,960
m=np.zeros((H,W),np.uint8);x,y=W-290,H-46
cv2.putText(m,'Avito',(x,y),cv2.FONT_HERSHEY_DUPLEX,1.7,255,3,cv2.LINE_AA)
for (dx,dy,r) in [(-40,-14,12),(-18,-30,8),(-22,-6,6),(-48,-36,5)]:cv2.circle(m,(x+dx,y+dy),r,255,-1,cv2.LINE_AA)
reg=cv2.dilate(m,np.ones((15,15)))>0
res=[]
for f in sorted(glob.glob(f'out/{tag}-[FGK]-*.jpg')):
  n=f.split(tag+'-')[1][:-4];c=cv2.imread(f'img4/{n}-clean.png').astype(np.float32);o=cv2.imread(f).astype(np.float32);w0=cv2.imread(f'img4/{n}.jpg').astype(np.float32)
  e=np.abs(o-c).mean(2)[reg].mean();e0=np.abs(w0-c).mean(2)[reg].mean()
  d=(o-c).mean(2);hp=np.abs(d-cv2.GaussianBlur(d,(0,0),6))[reg].mean()
  res.append((n,round(e0,1),round(e,2),round(hp,2)))
for r in res:print(*r)
if res:print('mean err',round(np.mean([r[2] for r in res]),2),'hp',round(np.mean([r[3] for r in res]),2),'n',len(res))
