const W=require(process.argv[2]),fs=require('fs'),tag=process.argv[3],dir='cache_'+tag;fs.rmSync(dir,{recursive:true,force:true});fs.mkdirSync(dir,{recursive:true});fs.mkdirSync('out',{recursive:true});
for(const fl of ['F','G','K']){const fsn=fs.readdirSync('img4').filter(f=>new RegExp('^'+fl+'-\\d\\.jpg$').test(f)).sort();
 const t=Date.now();const r=W.cleanPhotos(fsn.map(f=>fs.readFileSync('img4/'+f)),'avito',dir,fl);
 r.forEach((x,i)=>{const o='out/'+tag+'-'+fsn[i];if(x.buf||process.env.KEEP)fs.writeFileSync(o,x.buf||Buffer.alloc(0));else fs.rmSync(o,{force:true})});
 console.log(fl,r.map(x=>x.buf?x.how+':'+x.resid:'NO:'+x.why+(x.resid?':'+x.resid:'')).join(' '),(Date.now()-t)+'ms')}
