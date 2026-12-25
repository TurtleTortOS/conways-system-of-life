// Verifies the crossOriginIsolated SharedArrayBuffer band path and file:// fallback.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { chromium } = require('playwright')

const sweep = fs.readFileSync(path.join(__dirname, 'sweep.js'), 'utf8')
const large = fs.readFileSync(path.join(__dirname, 'large.js'), 'utf8')
const page = () => `<!doctype html><meta charset="utf-8"><script>
${sweep}
${large}
window.runTests=async()=>{
  const assert=(ok,msg)=>{if(!ok)throw Error(msg)}
  const equal=(a,b,msg)=>{
    if(a.length!==b.length)throw Error(msg+' length')
    for(let i=0;i<a.length;i++)if(a[i]!==b[i])throw Error(msg+' at '+i)
  }
  const bytes=Uint8Array.from(atob(sweepBytes),c=>c.charCodeAt(0))
  const kernel=new WebAssembly.Module(bytes)
  function reference(src,n,steps){
    const w=new WebAssembly.Instance(kernel).exports
    const view=i=>new Uint32Array(w.memory.buffer,w.wideBuffer(i),src.length)
    view(0).set(src)
    w.wideRun(n,6152,steps,0)
    return view(steps&1).slice()
  }
  function placeGlider(src,n,x,y){
    const stride=n/32
    const put=(x,y)=>src[((y+n)%n)*stride+(((x%n+n)%n)>>>5)]|=1<<(((x%n+n)%n)&31)
    for(const [dx,dy] of [[1,0],[2,1],[0,2],[1,2],[2,2]])put(x+dx,y+dy)
  }
  function dense(n,seed){
    let s=seed
    return Uint32Array.from({length:n*n/32},()=>s=(Math.imul(s,1664525)+1013904223)>>>0)
  }
  function sparse(n,seed){
    const a=dense(n,seed),stride=n/32,out=new Uint32Array(a.length)
    for(let y=0;y<n;y+=24)for(let x=0;x<n;x+=31){
      const row=y*stride,word=(x>>5)%stride
      out[row+word]^=a[row+word]&(1<<(x&31))
    }
    placeGlider(out,n,3,4);placeGlider(out,n,n-10,n-8)
    return out
  }
  const logs=[]
  const NativeWorker=window.Worker
  window.Worker=class extends NativeWorker{
    constructor(...args){super(...args);this.log=[];logs.push(this.log)}
    postMessage(message,transfer){this.log.push({message,transfer});return super.postMessage(message,transfer)}
  }
  const n=256,stride=n/32,pool=largePool(kernel,n,3)
  let report
  try{
    const a=sparse(n,123)
    const first=await pool.bands(a,7,true)
    equal(first.data,reference(a,n,7),'first')
    const saved=first.data.slice()
    // Next input differs and is later mutated in place.
    const b=dense(n,999)
    const second=await pool.bands(b,5,false)
    equal(second.data,reference(b,n,5),'second')
    equal(first.data,saved,'first stable after differing input')
    b[0]^=0xffffffff;b[stride*33]^=0x80000000
    const third=await pool.bands(b,5,false)
    equal(third.data,reference(b,n,5),'third after mutation')
    equal(first.data,saved,'first stable after mutation')
    assert(first.data!==second.data&&second.data!==third.data,'returned arrays distinct')
    // Grow shared buffers then reuse them for a shorter band.
    const c=sparse(n,777)
    const grown=await pool.bands(c,21,true)
    equal(grown.data,reference(c,n,21),'grown')
    const reused=await pool.bands(a,3,true)
    equal(reused.data,reference(a,n,3),'reused')
    equal(grown.data,reference(c,n,21),'grown stable')
    // Chunked advancement like app/bench loops.
    const base=sparse(n,4242)
    let data=base,total=0,skipped=0
    for(const steps of [1,7,16,32,64]){
      const result=await pool.bands(data,steps,steps%2===0)
      data=result.data;skipped+=result.skipped;total+=steps
    }
    equal(data,reference(base,n,total),'chunked')
    const hashed=await pool.hash(base.slice(),13)
    equal(hashed,reference(base,n,13),'hash')
    report={
      isolated:crossOriginIsolated,
      skipped:first.skipped+skipped,
      logs:logs.map(log=>({
        init:log.filter(e=>e.message.shared&&e.message.source).length,
        jobs:log.filter(e=>e.message.shared&&!e.message.source),
      })),
    }
  }finally{pool.close()}
  if(!crossOriginIsolated){
    logs.length=0
    const n=256,pool=largePool(kernel,n,2)
    try{
      const src=sparse(n,321)
      const result=await pool.bands(src,9,true)
      equal(result.data,reference(src,n,9),'fallback')
      const saved=result.data.slice()
      const next=await pool.bands(dense(n,11),4,false)
      equal(next.data,reference(dense(n,11),n,4),'fallback next')
      equal(result.data,saved,'fallback stable')
      report.fallbackTransfers=logs.reduce((sum,log)=>sum+log.reduce((s,e)=>s+((e.transfer&&e.transfer.length)||0),0),0)
    }finally{pool.close()}
  }
  return report
}
</script>`

async function test(browser, url, file) {
  const tab = await browser.newPage()
  const errors = []
  tab.on('pageerror', (e) => errors.push(e.message))
  try {
    if (!file)
      await tab.route(url, (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: page(),
          headers: {
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp'
          }
        })
      )
    await tab.goto(url)
    const result = await tab.evaluate(() => runTests())
    assert.deepEqual(errors, [])
    if (file) {
      assert.equal(result.isolated, false)
      assert.ok(result.fallbackTransfers > 0, 'file:// must use transfer fallback')
      for (const log of result.logs) {
        assert.equal(log.init, 0)
        assert.equal(log.jobs.length, 0)
      }
    } else {
      assert.equal(result.isolated, true)
      for (const log of result.logs) {
        assert.ok(log.init > 0, 'shared buffers initialized')
        assert.ok(log.jobs.length > 0, 'parallel jobs sent')
        for (const { message, transfer } of log.jobs) {
          assert.equal(message.shared, true)
          assert.deepEqual(Object.keys(message).sort(), ['length', 'shared', 'sparse', 'steps'])
          assert.equal(transfer, undefined)
        }
      }
    }
    console.log(file ? 'file:// fallback passed' : 'isolated SharedArrayBuffer path passed')
  } finally {
    await tab.close()
  }
}

async function main() {
  const browser = await chromium.launch({ args: ['--disable-gpu'] })
  const html = page()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conway-shared-'))
  const file = path.join(dir, 'page.html')
  fs.writeFileSync(file, html)
  try {
    await test(browser, 'https://conway.test/', false)
    await test(browser, 'file://' + file, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
