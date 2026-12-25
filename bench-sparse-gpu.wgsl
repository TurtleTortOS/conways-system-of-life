struct Params {
  n: u32,
  stride: u32,
  rule: u32,
  strips: u32,
  blocks: u32,
  tileCount: u32,
  maskWords: u32,
  pad: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> currentMask: array<u32>;
@group(0) @binding(2) var<storage, read_write> nextMask: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> activeCount: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> activeTiles: array<u32>;
@group(0) @binding(5) var<storage, read> source: array<u32>;
@group(0) @binding(6) var<storage, read_write> destination: array<u32>;
@group(0) @binding(7) var<storage, read_write> indirect: array<u32>;
@group(0) @binding(8) var<storage, read> dispatchInfo: array<u32>;

var<workgroup> tileChanged: atomic<u32>;

@compute @workgroup_size(64)
fn prepare(@builtin(global_invocation_id) id: vec3<u32>) {
  let wordIndex=id.x;
  if (wordIndex>=params.maskWords) { return; }
  atomicStore(&nextMask[wordIndex],0u);
  var mask=currentMask[wordIndex];
  while (mask!=0u) {
    let bit=mask&(0u-mask);
    let tile=wordIndex*32u+countTrailingZeros(bit);
    mask=mask^bit;
    if (tile<params.tileCount) {
      let slot=atomicAdd(&activeCount[0],1u);
      activeTiles[slot]=tile;
    }
  }
}

@compute @workgroup_size(1)
fn finalize() {
  let count=atomicLoad(&activeCount[0]);
  if (count==0u) {
    indirect[0]=1u;
    indirect[1]=0u;
  } else {
    let y=(count+65534u)/65535u;
    indirect[0]=(count+y-1u)/y;
    indirect[1]=y;
  }
  indirect[2]=1u;
  indirect[3]=0u;
}

fn readWord(row: u32, col: u32) -> u32 {
  return source[row*params.stride+col];
}
fn west(row: u32, col: u32) -> u32 {
  let current=readWord(row,col);
  let previousCol=select(col-1u,params.stride-1u,col==0u);
  let previous=readWord(row,previousCol);
  return (current<<1u)|(previous>>31u);
}
fn east(row: u32, col: u32) -> u32 {
  let current=readWord(row,col);
  let nextCol=select(col+1u,0u,col+1u==params.stride);
  let next=readWord(row,nextCol);
  return (current>>1u)|(next<<31u);
}
fn accumulate(value: u32, state: vec4<u32>) -> vec4<u32> {
  let two=state.x&value;
  let four=state.y&two;
  let eight=state.z&four;
  return vec4<u32>(state.x^value,state.y^two,state.z^four,state.w|eight);
}

// One workgroup evaluates one 128x8 tile. Finalize balances a 2D dispatch
// so every active tile fits within the per-dimension workgroup limits.
@compute @workgroup_size(4,8)
fn main(
  @builtin(workgroup_id) workgroup: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>
) {
  let count=atomicLoad(&activeCount[0]);
  let dispatchX=dispatchInfo[0];
  let slot=workgroup.y*dispatchX+workgroup.x;
  var strip=0u;
  var block=0u;
  if (local.x==0u && local.y==0u) { atomicStore(&tileChanged,0u); }
  workgroupBarrier();

  if (slot<count) {
    let tile=activeTiles[slot];
    strip=tile%params.strips;
    block=tile/params.strips;
    let x=strip*4u+local.x;
    let y=block*8u+local.y;
    let above=select(y-1u,params.n-1u,y==0u);
    let below=select(y+1u,0u,y+1u==params.n);
    let center=readWord(y,x);
    var countBits=vec4<u32>(0u,0u,0u,0u);
    countBits=accumulate(west(above,x),countBits);
    countBits=accumulate(readWord(above,x),countBits);
    countBits=accumulate(east(above,x),countBits);
    countBits=accumulate(west(y,x),countBits);
    countBits=accumulate(east(y,x),countBits);
    countBits=accumulate(west(below,x),countBits);
    countBits=accumulate(readWord(below,x),countBits);
    countBits=accumulate(east(below,x),countBits);
    var result=0u;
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
    destination[y*params.stride+x]=result;
    if ((result^center)!=0u) { atomicOr(&tileChanged,1u); }
  }
  workgroupBarrier();

  if (slot<count && local.x==0u && local.y==0u && atomicLoad(&tileChanged)!=0u) {
    for (var dy=0u;dy<3u;dy=dy+1u) {
      let row=(block+dy+params.blocks-1u)%params.blocks;
      for (var dx=0u;dx<3u;dx=dx+1u) {
        let col=(strip+dx+params.strips-1u)%params.strips;
        let index=row*params.strips+col;
        atomicOr(&nextMask[index/32u],1u<<(index%32u));
      }
    }
  }
}
