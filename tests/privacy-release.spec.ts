import { test, expect } from '@playwright/test';
const names=['googleAnalytics','googleAds','microsoftClarity','metaPixel','openaiAds'];
test.beforeEach(async({context,baseURL})=>{
 await context.route('**/*',async route=>{
  const url=new URL(route.request().url());
  if(url.origin!==new URL(baseURL!).origin) return route.abort();
  if(url.pathname==='/api/contact') return route.fulfill({json:{ok:true,requestId:'00000000-0000-4000-8000-000000000001',message:'Synthetischer Versand bestätigt'}});
  if(process.env.PRIVACY_LOCAL_ORIGIN){
    const local=process.env.PRIVACY_LOCAL_ORIGIN;
    const options={maxRedirects:0,headers:{...route.request().headers(),host:new URL(local).host}};
    let response=await route.fetch({url:local+url.pathname+url.search,...options});
    // Redirect follow-ups bypass context routing. Keep preview redirects local.
    for(let i=0;i<3 && response.headers().location;i++){
      const next=new URL(response.headers().location,local);
      response=await route.fetch({url:local+next.pathname+next.search,...options});
    }
    return route.fulfill({response});
  }
  return route.continue();
 });
});
async function observe(context:any,baseURL:string){
 const requests:string[]=[];context.on('request',(r:any)=>{if(new URL(r.url()).origin!==new URL(baseURL).origin)requests.push(r.url());});return requests;
}
test('released build requires fresh consent and enables only the requested released service',async({page,context,baseURL})=>{
 const requests=await observe(context,baseURL!);
 await context.addCookies([{name:'artbild_consent',url:baseURL!,value:encodeURIComponent(JSON.stringify({version:'2026-10-01.2',updatedAt:new Date().toISOString(),openaiPersonalizationOptOut:true,services:Object.fromEntries(names.map(n=>[n,true]))}))}]);
 await page.goto('/kontakt/');await page.waitForTimeout(400);
 expect(requests).toEqual([]);await expect(page.locator('[data-consent-dialog]')).toBeVisible();
 await page.getByRole('button',{name:'NUR NOTWENDIGE',exact:true}).click();
 await page.evaluate(()=>(window as any).artbildConsentApi.setConsent({services:{microsoftClarity:true,metaPixel:true}}));
 await expect.poll(()=>requests.filter(u=>u.includes('clarity.ms/tag/'))).toEqual(['https://www.clarity.ms/tag/pggts3h8y0']);
 const state=await page.evaluate(()=>(window as any).ArtbildConsent.services);
 expect(state.microsoftClarity).toBe(true);expect(state.metaPixel).toBe(true);
 expect(requests.some(u=>u.includes('/fbevents.js'))).toBe(true);expect(requests.every(u=>u.includes('clarity.ms/tag/') || u.includes('/fbevents.js'))).toBe(true);
 await Promise.all([page.waitForEvent('domcontentloaded'),page.evaluate(()=>(window as any).artbildConsentApi.setConsent({services:{microsoftClarity:false,metaPixel:false}}))]);
 const count=requests.length;await page.waitForTimeout(400);expect(requests).toHaveLength(count);
});
test('adding direct Clarity preserves a single Google page view and one conversion per inquiry', async ({page,context,baseURL}) => {
 const requests = await observe(context,baseURL!);
 await page.goto('/kontakt/');
 await page.getByRole('button',{name:'NUR NOTWENDIGE',exact:true}).click();
 expect(requests).toEqual([]);
 const result = await page.evaluate(() => {
   const api = (window as any).artbildConsentApi;
   api.setConsent({services:{googleAnalytics:true,googleAds:true}});
   api.setConsent({services:{microsoftClarity:true}});
   api.sync();
   window.dispatchEvent(new Event('pageshow'));
   const detail = {formId:'kontakt_anfrage_form',formType:'contact_request',eventId:'11111111-2222-4333-8444-555555555555'};
   for (let i=0; i<2; i++) window.dispatchEvent(new CustomEvent('artbild:form_success',{detail}));
   const queue = (window as any).dataLayer;
   const events = queue.filter((v:any) => v[0]==='event').map((v:any) => v[1]);
   return {
     configs: queue.filter((v:any) => v[0]==='config').map((v:any) => [v[1],v[2].send_page_view]),
     manualViews: events.filter((name:string) => name==='page_view'),
     leads: events.filter((name:string) => ['form_success','generate_lead'].includes(name)),
     conversions: events.filter((name:string) => name==='conversion'),
     mask: document.documentElement.getAttribute('data-clarity-mask'),
   };
 });
 expect(result.configs).toEqual([['G-TSWGFD1YKF',true],['AW-874983678',false]]);
 expect(result.manualViews).toEqual([]);
 expect(result.leads).toEqual(['form_success']);
 expect(result.conversions).toEqual(['conversion']);
 expect(result.mask).toBe('true');
 await expect.poll(()=>[...requests].sort()).toEqual([
   'https://www.clarity.ms/tag/pggts3h8y0',
   'https://www.googletagmanager.com/gtag/js?id=AW-874983678',
   'https://www.googletagmanager.com/gtag/js?id=G-TSWGFD1YKF',
 ]);
});
test('public pages and settings show five consent-dependent services and actual retention',async({page,context,baseURL})=>{
 const requests=await observe(context,baseURL!);
 for(const path of ['/','/kontakt/','/datenschutz/','/datenschutzerklaerung/','/fuer-agenten/']){
  const response=await page.goto(path);expect(response!.status()).toBeLessThan(400);
  if(path!='/fuer-agenten/')await expect(page.locator('[data-consent-dialog]'),path+' → '+page.url()).toBeVisible();
 }
 await page.goto('/datenschutz/');const content=await page.locator('main').innerText();
 for(const service of ['Google Analytics','Google Ads','Meta Pixel','Microsoft Clarity','OpenAI Ads'])expect(content).toContain(service);
 expect(content).toContain('deaktiviert');
 expect(content).toContain('Stand: 25. November 2026');
 expect(content).toContain('strenge Textmaskierung');
 expect(content).toContain('14 Monate');
 expect(content).toContain('_fbp');
 expect(content).toContain('_fbc');
 expect(content).not.toContain('ist im Meta-Konto ausgeschaltet');
 await page.getByRole('button',{name:'EINSTELLUNGEN',exact:true}).click();
 await expect(page.locator('[data-consent-dialog]')).toBeVisible();
 await expect(page.locator('[data-consent-service]')).toHaveCount(5);
 for(const name of names){const input=page.locator(`[data-consent-service="${name}"]`);await expect(input).toBeEnabled();await expect(input).not.toBeChecked();}
 await page.setViewportSize({width:320,height:740});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.screenshot({path:test.info().outputPath('released-settings.png')});expect(requests).toEqual([]);
});
test('contact success still works without tracking, with errors prevented from becoming leads',async({page,context,baseURL})=>{
 const requests=await observe(context,baseURL!);await page.goto('/kontakt/');await page.getByRole('button',{name:'NUR NOTWENDIGE',exact:true}).click();
 await page.locator('#contact-request-type').selectOption('hochzeit');
 await page.locator('#contact-name').fill('Privacy Canaryperson');await page.locator('#contact-email').fill('privacy-canary@example.test');
 await page.locator('#contact-event-date').fill('2027-06-12');await page.locator('#contact-location').fill('Privacy Canaryvenue');
 await page.locator('#contact-security-year').fill(String(new Date().getFullYear()));await page.locator('textarea[name="message"]').fill('PRIVATE_FORM_CANARY');await page.locator('input[name="privacy"]').check();
 await page.locator('form[data-track-form] button[type="submit"]').dblclick();await expect(page.locator('[data-contact-status]')).toContainText('Synthetischer Versand bestätigt');
 await page.waitForTimeout(1200);expect(requests).toEqual([]);expect((await context.cookies()).some(c=>/^(_ga|_gcl_|_fb|_cl|__op|__ob)/.test(c.name))).toBe(false);
});
