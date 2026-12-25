function lifeShader(code) {
  if (code.includes('fn packedLife(')) return code
  const helpers = `
fn packedMajority(a: u32, b: u32, c: u32) -> u32 {
  return (a&b)|((a^b)&c);
}
// Return the left, center and right packed words for one row. readWord keeps
// unused tail bits out of the torus, including at the horizontal seam.
fn packedHorizontal(row: u32, col: u32) -> vec3<u32> {
  let middle=readWord(row,col);
  let previousCol=select(col-1u,params.stride-1u,col==0u);
  let nextCol=select(col+1u,0u,col+1u==params.stride);
  let previous=readWord(row,previousCol);
  let next=readWord(row,nextCol);
  let left=(middle<<1u)|select(previous>>31u,previous>>params.last,col==0u);
  let right=(middle>>1u)|select(next<<31u,(next&1u)<<params.last,col+1u==params.stride);
  return vec3<u32>(left,middle,right);
}
// Bit-sliced B3/S23 from sweep.c's compactResult: retain each row's side
// planes, then reconstruct the count planes without a nine-count loop.
fn packedLife(a: vec3<u32>, b: vec3<u32>, c: vec3<u32>) -> u32 {
  let aSides=a.x^a.z;
  let aPair=a.x&a.z;
  let aLow=aSides^a.y;
  let aHigh=aPair|(aSides&a.y);
  let cSides=c.x^c.z;
  let cPair=c.x&c.z;
  let cLow=cSides^c.y;
  let cHigh=cPair|(cSides&c.y);
  let bSides=b.x^b.z;
  let bPair=b.x&b.z;
  let s=packedMajority(aLow,bSides,cLow);
  let ones=aLow^bSides^cLow;
  let two=aHigh^bPair^cHigh;
  let high=packedMajority(aHigh,bPair,cHigh);
  return (ones|b.y)&(two^s)&~(high|(two&s));
}
`
  const fastPath = `  if (params.rule==6152u) {
    let result=packedLife(packedHorizontal(above,x),packedHorizontal(y,x),packedHorizontal(below,x));
    destination[index]=select(result,result&params.tail,x+1u==params.stride);
    return;
  }
`
  return code
    .replace('@compute @workgroup_size(8,8)', helpers + '@compute @workgroup_size(8,8)')
    .replace('  let center=readWord(y,x);', fastPath + '  let center=readWord(y,x);')
}
if (typeof module !== 'undefined' && module.exports) module.exports = lifeShader
