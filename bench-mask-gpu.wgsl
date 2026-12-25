struct Params {
  n: u32,
  stride: u32,
  rule: u32,
  tail: u32,
  last: u32,
  strips: u32,
  blocks: u32,
  pad: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> currentMask: array<u32>;
@group(0) @binding(2) var<storage, read_write> nextMask: array<u32>;
@group(0) @binding(3) var<storage, read> source: array<u32>;
@group(0) @binding(4) var<storage, read_write> destination: array<u32>;

var<workgroup> neighborDirty: u32;
var<workgroup> tileChanged: atomic<u32>;

// Cell math is copied from the resident gpuRun kernel so the benchmark
// isolates the dirty-flag skipping instead of the inner loop.
fn readWord(row: u32, col: u32) -> u32 {
  let value=source[row*params.stride+col];
  if (col+1u==params.stride) { return value&params.tail; }
  return value;
}
fn west(row: u32, col: u32) -> u32 {
  let current=readWord(row,col);
  let previousCol=select(col-1u,params.stride-1u,col==0u);
  let previous=readWord(row,previousCol);
  let wrapped=select(previous>>31u,previous>>params.last,col==0u);
  return (current<<1u)|wrapped;
}
fn east(row: u32, col: u32) -> u32 {
  let current=readWord(row,col);
  let nextCol=select(col+1u,0u,col+1u==params.stride);
  let next=readWord(row,nextCol);
  let wrapped=select(next<<31u,(next&1u)<<params.last,col+1u==params.stride);
  return (current>>1u)|wrapped;
}
fn accumulate(value: u32, state: vec4<u32>) -> vec4<u32> {
  let two=state.x&value;
  let four=state.y&two;
  let eight=state.z&four;
  return vec4<u32>(state.x^value,state.y^two,state.z^four,state.w|eight);
}
fn packedMajority(a: u32, b: u32, c: u32) -> u32 {
  return (a&b)|((a^b)&c);
}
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

// One workgroup owns one 128x8 tile and one persistent dirty flag (one u32
// per tile, so the owning workgroup writes it with a plain store). The flag
// means the tile changed during the previous generation. When the whole 3x3
// tile neighborhood is clean, the destination plane still holds the state
// from two generations ago, which provably equals the next state, so the
// workgroup skips all cell math and only clears its own next flag. Board
// planes and flag planes ping-pong together in a single dispatch per
// generation.
@compute @workgroup_size(4,8)
fn main(
  @builtin(workgroup_id) workgroup: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>
) {
  let strip=workgroup.x;
  let block=workgroup.y;
  let tile=block*params.strips+strip;
  if (local.x==0u && local.y==0u) {
    atomicStore(&tileChanged,0u);
    let westCol=select(strip-1u,params.strips-1u,strip==0u);
    let eastCol=select(strip+1u,0u,strip+1u==params.strips);
    let northRow=select(block-1u,params.blocks-1u,block==0u);
    let southRow=select(block+1u,0u,block+1u==params.blocks);
    let north=northRow*params.strips;
    let middle=block*params.strips;
    let south=southRow*params.strips;
    var dirty=currentMask[north+westCol];
    dirty=dirty|currentMask[north+strip];
    dirty=dirty|currentMask[north+eastCol];
    dirty=dirty|currentMask[middle+westCol];
    dirty=dirty|currentMask[middle+strip];
    dirty=dirty|currentMask[middle+eastCol];
    dirty=dirty|currentMask[south+westCol];
    dirty=dirty|currentMask[south+strip];
    dirty=dirty|currentMask[south+eastCol];
    neighborDirty=dirty;
  }
  workgroupBarrier();
  let dirty=workgroupUniformLoad(&neighborDirty);
  if (dirty==0u) {
    // Clean neighborhood: the destination plane already holds the next state.
    if (local.x==0u && local.y==0u) { nextMask[tile]=0u; }
    return;
  }
  let x=strip*4u+local.x;
  let y=block*8u+local.y;
  let above=select(y-1u,params.n-1u,y==0u);
  let below=select(y+1u,0u,y+1u==params.n);
  var center=0u;
  var result=0u;
  if (params.rule==6152u) {
    let a=packedHorizontal(above,x);
    let b=packedHorizontal(y,x);
    let c=packedHorizontal(below,x);
    center=b.y;
    result=packedLife(a,b,c);
  } else {
    center=readWord(y,x);
    var countBits=vec4<u32>(0u,0u,0u,0u);
    countBits=accumulate(west(above,x),countBits);
    countBits=accumulate(readWord(above,x),countBits);
    countBits=accumulate(east(above,x),countBits);
    countBits=accumulate(west(y,x),countBits);
    countBits=accumulate(east(y,x),countBits);
    countBits=accumulate(west(below,x),countBits);
    countBits=accumulate(readWord(below,x),countBits);
    countBits=accumulate(east(below,x),countBits);
    for (var i=0u;i<9u;i=i+1u) {
      let gate=(params.rule>>i)&513u;
      if (gate!=0u) {
        var gateBits=countBits.w;
        if (i<8u) {
          gateBits=select(~countBits.x,countBits.x,(i&1u)!=0u)&
            select(~countBits.y,countBits.y,(i&2u)!=0u)&
            select(~countBits.z,countBits.z,(i&4u)!=0u)&~countBits.w;
        }
        var value=center;
        if (gate==1u) { value=~center; }
        if (gate==513u) { value=~0u; }
        result=result|(gateBits&value);
      }
    }
  }
  if (x+1u==params.stride) { result=result&params.tail; }
  destination[y*params.stride+x]=result;
  if ((result^center)!=0u) { atomicOr(&tileChanged,1u); }
  workgroupBarrier();
  if (local.x==0u && local.y==0u) {
    nextMask[tile]=select(0u,1u,atomicLoad(&tileChanged)!=0u);
  }
}
