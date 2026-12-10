import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import {once} from 'node:events';
import {fetchWithTransportRetry,isLoopbackConnectFailure} from '../src/fetch-util.ts';
import {confirmWatcherIdentity} from '../src/server.ts';
import {_resetUpstreamCircuitsForTest,recordUpstreamCircuitFailure,upstreamCircuitBlockReason} from '../src/upstream-alerts.ts';
test('loopback startup recovery waits for a local listener within the bounded budget',async()=>{
 const server=http.createServer((_q,r)=>r.end('ready'));server.listen(0,'127.0.0.1');await once(server,'listening');const port=(server.address() as any).port;server.close();await once(server,'close');const timer=setTimeout(()=>server.listen(port,'127.0.0.1'),30);
 try{const result=await fetchWithTransportRetry(`http://127.0.0.1:${port}`,{method:'GET'},3000);assert.equal(await result.response.text(),'ready');result.clearTimer()}finally{clearTimeout(timer);if(server.listening){server.close();await once(server,'close')}}
});
test('loopback classifier excludes remote hosts and non-connect failures',()=>{assert(isLoopbackConnectFailure('http://localhost','connect-refused'));assert(isLoopbackConnectFailure('http://[::1]','upstream-unreachable'));assert(!isLoopbackConnectFailure('https://remote.example','connect-refused'));assert(!isLoopbackConnectFailure('http://localhost','dns-failure'))});
test('a local connect failure does not let the breaker suppress startup recovery; proxied calls stay blocked',()=>{const failure=Object.assign(new Error('connect refused'),{code:'ECONNREFUSED'});const url='http://127.0.0.1:4567';_resetUpstreamCircuitsForTest();for(let i=0;i<6;i++)recordUpstreamCircuitFailure(url,failure,false);assert.equal(upstreamCircuitBlockReason(url),undefined);_resetUpstreamCircuitsForTest();for(let i=0;i<6;i++)recordUpstreamCircuitFailure(url,failure,true);assert(upstreamCircuitBlockReason(url));_resetUpstreamCircuitsForTest()});
test('watchdog confirms process birth identity and rejects PID reuse and changed registrations',async()=>{const births=new Map([[12,Promise.resolve('born-a')]]),lastSeen=new Map<number,number>();assert(await confirmWatcherIdentity(12,births,lastSeen,async()=> 'born-a'));assert(lastSeen.has(12));assert(!await confirmWatcherIdentity(12,births,lastSeen,async()=> 'born-b'));assert(!await confirmWatcherIdentity(12,births,lastSeen,async()=>{births.set(12,Promise.resolve('born-a'));return 'born-a'}))});
