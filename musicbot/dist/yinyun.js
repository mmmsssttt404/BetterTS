// Thin Subsonic adapter: search, recording matching and media caching run in Yinyun.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './config.js';

export function isYinyunId(value) {
    return typeof value === 'string' && /^yy:[A-Za-z0-9_-]{1,320}$/.test(value);
}
function rawId(value) {
    if (!isYinyunId(value)) throw new Error('综合音乐歌曲编号无效');
    return value.slice(3);
}
function readConfig() {
    try {return JSON.parse(readFileSync(join(dataDir,'yinyun.json'),'utf8'));}
    catch {throw new Error('综合音乐服务尚未配置');}
}

export function createYinyunClient({config=readConfig,fetchRequest=fetch}={}) {
    let coverToken=null;
    function requestData(method,params) {
        const cfg = typeof config === 'function' ? config() : config;
        if (!cfg?.url || !cfg?.username || !cfg?.password) throw new Error('综合音乐服务尚未配置');
        const salt = randomBytes(12).toString('hex');
        const token = createHash('md5').update(cfg.password+salt).digest('hex');
        return {
            url:new URL(`rest/${method}.view`,cfg.url.replace(/\/?$/,'/')).href,
            options:{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
                body:new URLSearchParams({...params,u:cfg.username,t:token,s:salt,v:'1.16.1',c:'TS3MusicBot',f:'json'}).toString()}
        };
    }
    async function request(method,params={},timeout=8000,signal) {
        const {url,options}=requestData(method,params);
        const controller=new AbortController();
        const timer=setTimeout(()=>controller.abort(),timeout);
        try {
            const response=await fetchRequest(url,{...options,signal:signal ? AbortSignal.any([controller.signal,signal]) : controller.signal});
            if (!response.ok) throw new Error(`综合音乐服务响应异常（HTTP ${response.status}）`);
            const result=(await response.json())['subsonic-response'];
            if (result?.status !== 'ok') throw new Error(`综合音乐服务请求失败（${result?.error?.code || '未知错误'}）`);
            return result;
        } catch(error) {
            if (signal?.aborted) throw new Error('音源请求已取消');
            if (controller.signal.aborted) throw new Error('综合音乐搜索超时，请稍后重试');
            if (error instanceof TypeError) throw new Error('暂时无法连接综合音乐服务');
            throw error;
        } finally {clearTimeout(timer);}
    }
    async function search(keyword,page=1,limit=10,{signal,timeoutMs=8000}={}) {
        const pageNumber=Math.max(1,Math.floor(Number(page)||1));
        const pageSize=Math.min(50,Math.max(1,Math.floor(Number(limit)||10)));
        const offset=(pageNumber-1)*pageSize;
        // The server deduplicates before pagination. One extra song detects a next page.
        const result=await request('search3',{query:String(keyword).trim(),songCount:pageSize+1,songOffset:offset,artistCount:0,albumCount:0},timeoutMs,signal);
        const songs=result.searchResult3?.song || [];
        return {
            tracks:songs.slice(0,pageSize).map(song=>({
                id:'yy:'+song.id,source:'yinyun',name:song.title||song.name||'未知歌曲',artist:song.artist||'未知歌手',
                durationMs:Math.round((Number(song.duration)||0)*1000),album:song.album||''
            })),
            hasMore:songs.length>pageSize
        };
    }
    async function openAudio(track,{signal}={}) {
        if (signal?.aborted) throw new Error('音源请求已取消');
        const {url,options}=requestData('stream',{id:rawId(track.id),maxBitRate:0,preferLossless:1,title:track.name||'',artist:track.artist||''});
        const controller=new AbortController();
        const abort=()=>controller.abort();
        signal?.addEventListener('abort',abort,{once:true});
        if (signal?.aborted) controller.abort();
        const timer=setTimeout(abort,20000);
        try {
            const response=await fetchRequest(url,{...options,signal:controller.signal});
            const type=(response.headers.get('content-type')||'').toLowerCase();
            if (!response.ok || !response.body || !(type.startsWith('audio/') || type.includes('octet-stream'))) {
                await response.body?.cancel();
                throw new Error('综合音乐服务未返回可播放的音频');
            }
            return {kind:'http',body:response.body,quality:response.headers.get('x-yinyun-source-quality')||'unknown'};
        } catch(error) {
            if (controller.signal.aborted) throw new Error(signal?.aborted?'音源请求已取消':'获取综合音乐音频超时');
            if (error instanceof TypeError) throw new Error('暂时无法连接综合音乐服务');
            throw error;
        } finally {
            // Only response headers have a timeout; long audio bodies use the existing player watchdog.
            clearTimeout(timer);signal?.removeEventListener('abort',abort);
        }
    }
    async function cover(track) {
        try {
            const {url,options}=requestData('getCoverArt',{id:rawId(track.id),size:300});
            const signal=AbortSignal.timeout(5000);
            let response=await fetchRequest(url,{...options,signal,redirect:'manual'});
            if ([301,302,303,307,308].includes(response.status)) {
                const imageUrl=new URL(response.headers.get('location'),url).href;
                await response.body?.cancel();
                const cfg=typeof config==='function'?config():config;
                const root=cfg.url.replace(/\/?$/,'/');
                // Keep all requests on the music server, including public cover redirects.
                // This avoids depending on the bot host's external DNS or exposing auth URLs.
                const login=async()=>{
                    const r=await fetchRequest(new URL('api/v1/player/user/login',root).href,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:cfg.username,password:cfg.password}),signal});
                    if(!r.ok)throw new Error('封面认证失败');
                    coverToken=(await r.json()).token;
                    if(!coverToken)throw new Error('封面认证失败');
                };
                if(!coverToken)await login();
                const proxy=new URL('api/v1/player/music/download',root);
                proxy.search=new URLSearchParams({url:imageUrl,filename:'cover.jpg',inline:'1'}).toString();
                const fetchCover=()=>fetchRequest(proxy.href,{headers:{'x-user-name':cfg.username,'x-user-token':coverToken},signal});
                response=await fetchCover();
                if(response.status===401){await response.body?.cancel();await login();response=await fetchCover();}
            }
            if (!response.ok || !(response.headers.get('content-type')||'').startsWith('image/')) return null;
            return Buffer.from(await response.arrayBuffer());
        } catch {return null;}
    }
    async function lyrics(id) {
        try {return String((await request('getLyrics',{id:rawId(id)},5000)).lyrics?.value || '');}
        catch {return '';}
    }
    return {search,openAudio,cover,lyrics};
}
export const yinyun=createYinyunClient();
export const search=(...args)=>yinyun.search(...args);
