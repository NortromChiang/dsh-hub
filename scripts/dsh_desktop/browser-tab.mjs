import { openDesktop, workspace } from './desktop.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const guideBrowser = 'button[data-sidebar-right-guide-entry="browser"]';
export async function connectDesktopGuest(initialUrl) {
  const destination = new URL(initialUrl);
  assert.equal(destination.protocol, 'http:');
  assert.equal(destination.hostname, '127.0.0.1');
  assert.ok(+destination.port >= 1024);
  const desktop = await openDesktop();
  const visible=(selector)=>desktop.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).some(e=>e.offsetWidth>0&&getComputedStyle(e).visibility==='visible'&&!e.closest('[hidden],[aria-hidden="true"]'))`);
  const click=(selector)=>desktop.evaluate(`(() => {const e=Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e=>e.offsetWidth>0&&getComputedStyle(e).visibility==='visible'&&!e.closest('[hidden],[aria-hidden="true"]'));if(!e)return false;e.click();return true})()`);
  try {
    const result=await desktop.until(async()=>{try{return await desktop.rpc('workspace/create',{request:{path:workspace}})}catch(e){if(!e.message.includes('HTTP 503'))throw e;return false}}, 'Local isolated workspace controller unavailable', 45000);
    assert.equal(result.workspace.path,workspace);
    await desktop.until(()=>visible('button[aria-label="选择工作区"]'),'Local workspace picker unavailable');
    const selected=await desktop.evaluate(`Boolean(document.querySelector('[data-conversation-session]')&&document.querySelector('button[aria-label="选择工作区"]')?.textContent.trim()==='workspace')`);
    if (!selected) {
      await desktop.clickButton('选择工作区');
      await desktop.until(()=>visible('[role=menu]'),'Workspace chooser unavailable');
      await desktop.clickButton('workspace','[role=menu]');
    }
    await desktop.until(()=>desktop.evaluate(`document.querySelector('[data-conversation-session]')?.dataset.conversationSession`),'Local blank Desktop Session unavailable');
    await delay(650);
    if (!await visible(guideBrowser)) await click('button[aria-label="打开右侧边栏"]');
    await delay(330);
    if (!await visible(guideBrowser)) await click('button[aria-label="新标签页"]');
    await desktop.until(()=>visible(guideBrowser),'Signed Desktop Browser guide unavailable');
    assert.ok(await click(guideBrowser));
    const form = await desktop.until(()=>desktop.evaluate(`(() => {
      const input = Array.from(document.querySelectorAll('input')).find(e=>e.getBoundingClientRect().width>0&&e.form?.querySelector('button[type=submit]')&&e.closest('[data-sidebar-right-open]'));
      return input?.getAttribute('aria-label')??null;
    })()`),'Browser address field unavailable');
    const populate=await desktop.evaluate(`(() => {
      const input = Array.from(document.querySelectorAll('input')).find(e=>e.getAttribute('aria-label')===${JSON.stringify(form)}&&e.getBoundingClientRect().width>0);
      if (!input?.form) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(destination.href)});
      input.dispatchEvent(new Event('input',{bubbles:true}));
      return true;
    })()`);
    assert.equal(populate,true);
    await delay(100);
    const submitted=await desktop.evaluate(`(() => { const input=Array.from(document.querySelectorAll('input')).find(e=>e.getAttribute('aria-label')===${JSON.stringify(form)}&&e.getBoundingClientRect().width>0); if(!input?.form)return false; input.form.requestSubmit();return true;})()`);
    assert.equal(submitted,true);
    const currentTarget = async () => {
      const targets = await desktop.cdp('Target.getTargets');
      const matching = targets.targetInfos.find(t => t.type !== 'iframe' && t.url.startsWith(destination.origin+'/'));
      if (!matching) return null;
      return { targetId:matching.targetId,type:matching.type,origin:new URL(matching.url).origin };
    };
    const target = await desktop.until(currentTarget, 'Signed Desktop guest did not navigate',30000);
    const guestId = (await desktop.cdp('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
    const evalGuest = async (expression) => {
      const result = await desktop.cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},guestId);
      if (result.exceptionDetails) throw new Error('Guest DOM operation failed: '+String(result.exceptionDetails.exception?.description??result.exceptionDetails.text).split('\n')[0].slice(0,180));
      return result.result.value;
    };
    return { ...desktop, evalGuest, guestId, guestType:target.type };
  } catch (error) {
    await desktop.close();
    throw error;
  }
}
