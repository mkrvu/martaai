import cv2,numpy as np,os
exec(open('gen3.py').read().split("W,H=1280,960")[0].replace("os.makedirs('img',exist_ok=True)","os.makedirs('img4',exist_ok=True)"))
rng=np.random.default_rng(11)
def floor(w,h,base):
    t=cv2.resize(rng.normal(0,1,(h,max(2,w//40))).astype(np.float32),(w,h))*10   # волокна дерева
    t+=cv2.GaussianBlur(rng.normal(0,1,(h,w)).astype(np.float32),(0,0),1.5)*6
    return np.clip(np.array(base,np.float32)[None,None,:]+t[...,None],0,255)
W,H=1280,960
for flat,n in [('F',7),('G',5),('K',2)]:
  for i in range(n):
    c=photo(W,H,bright=False)
    base=[60+rng.uniform(-8,8),110+rng.uniform(-8,8),165+rng.uniform(-10,10)]   # BGR: пол «дерево»
    c[H-260:,W-520:]=floor(520,260,base)
    a,s=stamp(W,H)
    cv2.imwrite(f'img4/{flat}-{i}-clean.png',c.astype(np.uint8));cv2.imwrite(f'img4/{flat}-{i}.jpg',apply(c,a,s).astype(np.uint8),[cv2.IMWRITE_JPEG_QUALITY,88])
print('ok')
