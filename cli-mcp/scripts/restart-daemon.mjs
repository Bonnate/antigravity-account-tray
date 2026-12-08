import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { RemoteGeminiSupervisor } from '../src/remote-supervisor.mjs';

const remote = new RemoteGeminiSupervisor();
const endpointFile = path.join(remote.stateDir,'daemon.json');
if (existsSync(endpointFile)) {
  const endpoint = JSON.parse(readFileSync(endpointFile,'utf8'));
  if (endpoint.stateDir !== remote.stateDir) throw new Error('Daemon belongs to a different state directory; preserved.');
  remote.port=endpoint.port;remote.secret=readFileSync(path.join(remote.stateDir,'daemon.secret'),'utf8').trim();
  let running = true;
  try { process.kill(endpoint.pid,0); } catch(error) { if(error.code==='ESRCH')running=false;else throw error; }
  if (running) {
    // The daemon refuses shutdown while any Owner has queued or running jobs.
    await remote.request('shutdown');
    await new Promise(resolve=>setTimeout(resolve,150));
  }
}
const health=await remote.call('health');
console.log(JSON.stringify({ok:health.ok,runtime:health.runtime,daemonVersion:health.daemonVersion,daemonPid:health.daemonPid}));
