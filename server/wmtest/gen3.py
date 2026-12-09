import cv2,numpy as np,os,sys
rng=np.random.default_rng(7)
os.makedirs('img',exist_ok=True)
def photo(w,h,bright=False):
    lo,hi=(170,245) if bright else (50,230)
    base=rng.uniform(lo,hi,(h//80+2,w//80+2,3)).astype(np.float32)
    img=cv2.resize(base,(w,h),interpolation=cv2.INTER_CUBIC)
    if not bright:
        for _ in range(rng.integers(5,12)):
            x,y=rng.integers(0,w),rng.integers(0,h);ww,hh=rng.integers(40,w//2),rng.integers(40,h//2)
            cv2.rectangle(img,(int(x),int(y)),(int(x+ww),int(y+hh)),rng.uniform(20,240,3).tolist(),-1)
        for _ in range(rng.integers(5,15)):
            cv2.line(img,tuple(int(v) for v in rng.integers(0,[w,h])),tuple(int(v) for v in rng.integers(0,[w,h])),rng.uniform(0,255,3).tolist(),int(rng.integers(1,5)))
    tex=cv2.GaussianBlur(rng.normal(0,1,(h,w)).astype(np.float32),(0,0),2.0)*25  # текстура (ткань, дерево)
    img=img+tex[...,None]
    img=cv2.GaussianBlur(img,(0,0),1.0)+rng.normal(0,3,(h,w,3))
    return np.clip(img,0,255).astype(np.float32)
def stamp(w,h):
    m=np.zeros((h,w),np.uint8)
    x,y=w-290,h-46
    cv2.putText(m,'Avito',(x,y),cv2.FONT_HERSHEY_DUPLEX,1.7,255,3,cv2.LINE_AA)
    for (dx,dy,r) in [(-40,-14,12),(-18,-30,8),(-22,-6,6),(-48,-36,5)]:cv2.circle(m,(x+dx,y+dy),r,255,-1,cv2.LINE_AA)
    m=m.astype(np.float32)/255
    sh=cv2.GaussianBlur(np.roll(np.roll(m,2,0),1,1),(0,0),2.2)   # мягкая тёмная тень
    return m*0.6, np.clip(sh*0.45,0,1)
def apply(c,a,s):
    o=c*(1-s[...,None])            # тень (чёрная)
    o=o*(1-a[...,None])+255*a[...,None]
    return np.clip(o,0,255)
W,H=1280,960
for flat,n in [('A',8),('B',6),('C',2)]:
  for i in range(n):
    c=photo(W,H,bright=(i%3==0));a,s=stamp(W,H)
    cv2.imwrite(f'img/{flat}-{i}-clean.png',c.astype(np.uint8));cv2.imwrite(f'img/{flat}-{i}.jpg',apply(c,a,s).astype(np.uint8),[cv2.IMWRITE_JPEG_QUALITY,88])
print('ok')
