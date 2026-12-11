// Complete private serving once this Mac is authenticated to the user's tailnet.
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
const exec=promisify(execFile)
const binary=process.env.FANTASY_TAILSCALE_BIN||'tailscale'
const connection=process.env.FANTASY_TAILSCALE_SOCKET
  ? [`--socket=${process.env.FANTASY_TAILSCALE_SOCKET}`] : []
async function publish(){
  try{
    const {stdout}=await exec(binary,[...connection,'status','--json'])
    const state=JSON.parse(stdout)
    if(state.BackendState!=='Running')return false
    await exec(binary,[...connection,'serve','--bg','--http=80','http://127.0.0.1:4178'])
    // ts.net is HSTS-preloaded, so browsers need HTTPS; :443 already belongs to T3.
    await exec(binary,[...connection,'serve','--bg','--https=8444','http://127.0.0.1:4178'])
    const host=state.Self.DNSName.replace(/\.$/,'')
    console.log(`Courtside: https://${host}:8444/ (http://${host}/ for non-browser clients)`)
    return true
  }catch(error){console.error(error.message);return false}
}
while(!await publish())await new Promise(resolve=>setTimeout(resolve,15000))
