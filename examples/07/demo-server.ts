/** 示例用的最小 stdio 服务端源码。只写 JSON-RPC 到 stdout，不是通用 MCP 服务框架。 */
export const demoMcpServerSource = String.raw`
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const mode = process.argv[1];
if (process.argv[2]) writeFileSync(process.argv[2], String(process.pid));
if (mode === 'stubborn') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
let initialized = false;
let cancellations = 0;
const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, result}) + '\n');
const fail = (id, message) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, error:{code:-32602,message}}) + '\n');
const add = {name:'remote_add', description:'远端加法，输入 13 会返回示例业务错误', inputSchema:{type:'object', properties:{a:{type:'number'},b:{type:'number'}},required:['a','b'],additionalProperties:false}};
const echo = {name:'remote_echo', description:'回显文本', inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false}};
const input = createInterface({input:process.stdin});
input.on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  const {id, method, params} = request;
  if (method === 'notifications/initialized') { initialized = true; return; }
  if (method === 'notifications/cancelled') { cancellations++; return; }
  if (id === undefined) return;
  if (method === 'initialize') {
    if (mode === 'hang_init') return;
    send(id,{protocolVersion:'2025-11-25',capabilities:mode === 'no_tools' ? {} : {tools:{}},serverInfo:{name:'demo-local-tools',version:'1.0.0'}});
    return;
  }
  if (!initialized) { fail(id,'缺少 initialized 通知'); return; }
  if (method === 'tools/list') {
    send(id, params?.cursor === 'next' ? {tools:[echo]} : {tools:[add],nextCursor:'next'});
    return;
  }
  if (method === 'tools/call') {
    if (params.name === 'remote_echo') {
      if (params.arguments.text === 'exit') process.exit(0);
      send(id,{content:[{type:'text',text:params.arguments.text === 'cancellations' ? String(cancellations) : params.arguments.text}]});
      return;
    }
    if (params.name !== 'remote_add') { fail(id,'未知工具'); return; }
    const {a,b} = params.arguments;
    if (mode === 'hang_call') return;
    if (mode === 'rpc_error') { fail(id,'示例协议错误'); return; }
    if (mode === 'bad_result') { send(id,{content:'not an array'}); return; }
    if (mode === 'slow_call') { setTimeout(() => send(id,{content:[{type:'text',text:String(a+b)}]}),100); return; }
    if (typeof a !== 'number' || typeof b !== 'number' || a === 13) {
      send(id,{isError:true,content:[{type:'text',text:'示例业务错误：需要数字且 a 不能是 13'}]});
      return;
    }
    send(id,{content:[{type:'text',text:String(a+b)}]});
    return;
  }
  fail(id,'未知方法');
});
input.on('close', () => { if (mode !== 'stubborn') process.exit(0); });
`;
