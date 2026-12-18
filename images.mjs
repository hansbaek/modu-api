import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { isIPv4 } from 'node:net';

const limit=5*1024*1024;
function rejectImage(message,status=400) {
  throw Object.assign(new Error(message),{status,code:'image'});
}
function publicAddress(ip) {
  if (!isIPv4(ip)) return false;
  const [a,b,c]=ip.split('.').map(Number);
  return !(a===0 || a===10 || a===127 || a>=224 || (a===100 && b>=64 && b<=127) ||
    (a===169 && b===254) || (a===172 && b>=16 && b<=31) ||
    (a===192 && (b===168 || (b===0 && (c===0 || c===2)) || (b===88 && c===99))) ||
    (a===198 && (b===18 || b===19 || (b===51 && c===100))) || (a===203 && b===0 && c===113));
}
async function download(src) {
  let u;
  try {u=new URL(src);} catch {rejectImage('이미지 URL 형식을 확인하세요.');}
  if (u.protocol!=='https:' || u.username || u.password || u.port || u.hostname.includes(':') || u.hostname==='localhost' || src.length>8192)
    rejectImage('공개 HTTPS 주소(443) 또는 base64 데이터 URL만 지원합니다.');
  const signal=AbortSignal.timeout(12000);
  try {
    const addresses=await Promise.race([lookup(u.hostname,{all:true,family:4}),
      new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))]);
    if (!addresses.length || !addresses.every(a=>publicAddress(a.address))) rejectImage('공개 IPv4 이미지 서버만 지원합니다.');
    // Pin the address checked above. Never follow a redirect or forward the local API key.
    const response=await new Promise((resolve,reject)=>{
      get(u,{agent:false,signal,family:4,autoSelectFamily:false,
        lookup:(_host,_options,cb)=>cb(null,addresses[0].address,4),
        headers:{Accept:'image/png,image/jpeg,image/webp'}},resolve).once('error',reject);
    });
    if (response.statusCode!==200) {response.destroy();rejectImage('이미지 서버가 원본을 반환하지 않았습니다. 리디렉션 없는 URL을 사용하세요.');}
    const chunks=[];
    let size=0;
    for await (const chunk of response) {
      size+=chunk.length;
      if (size>limit) rejectImage('이미지는 한 장당 5 MiB까지 지원합니다.',413);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch(e) {
    if (e.code==='image') throw e;
    rejectImage('이미지를 다운로드하지 못했습니다. base64 데이터 URL로 다시 시도하세요.');
  }
}
async function loadImage(src) {
  let bytes,declared;
  if (src.startsWith('data:')) {
    const sep=src.indexOf(',');
    const header=sep>0 && sep<60 && /^data:(image\/(?:png|jpeg|webp));base64$/i.exec(src.slice(0,sep));
    if (!header) rejectImage('PNG, JPEG, WebP의 base64 데이터 URL을 사용하세요.');
    declared=header[1].toLowerCase();
    const encoded=src.slice(sep+1);
    if (encoded.length>4*Math.ceil(limit/3)) rejectImage('이미지는 한 장당 5 MiB까지 지원합니다.',413);
    if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) rejectImage('base64 인코딩을 확인하세요.');
    bytes=Buffer.from(encoded,'base64');
    const canonical=bytes.toString('base64');
    if (canonical!==encoded && canonical.replace(/=+$/,'')!==encoded) rejectImage('base64 인코딩을 확인하세요.');
  } else bytes=await download(src);
  if (bytes.length>limit) rejectImage('이미지는 한 장당 5 MiB까지 지원합니다.',413);
  const prefix=bytes.subarray(0,12).toString('hex');
  const mime=prefix.startsWith('89504e470d0a1a0a')?'image/png':prefix.startsWith('ffd8ff')?'image/jpeg':
    prefix.startsWith('52494646') && prefix.endsWith('57454250')?'image/webp':null;
  if (!mime || declared && declared!==mime) rejectImage('이미지 데이터와 파일 형식을 확인하세요.');
  return {mime,data:bytes.toString('base64'),size:bytes.length};
}

export async function prepareImages(model,sources) {
  if (!sources.length) return [];
  if (model==='goover' || model==='goover-general') rejectImage('이음큐브 화면은 이미지 첨부를 지원하지 않습니다.',422);
  if (sources.length>(model==='kakao'?1:4)) rejectImage('한 요청에 톡톡박사는 한 장, 에이닷올은 최대 네 장을 받습니다.');
  const images=[];
  let total=0;
  for (const src of sources) {
    const image=await loadImage(src);
    total+=image.size;
    if (total>10*1024*1024) rejectImage('이미지 합계는 10 MiB까지 지원합니다.',413);
    images.push(image);
  }
  return images;
}
