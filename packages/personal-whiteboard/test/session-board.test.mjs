import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

let server, browser, url;
const channel = 'session-whiteboard';
const mermaidScriptPath = new URL('../../../src/nsh-ui/assets/vendor/mermaid-11.17.2/mermaid.min.js', import.meta.url);
const boardScriptPath = new URL('../../../src/nsh-ui/assets/vendor/session-whiteboard.js', import.meta.url);
before(async () => {
  const mermaidScript = readFileSync(mermaidScriptPath);
  const script = readFileSync(boardScriptPath);
  const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src data: blob:; img-src data: blob:; connect-src data: blob:">
    <style>html,body,#root{height:100%;margin:0}</style><div id="root"></div><script src="/mermaid.min.js"></script><script src="/board.js"></script>`;
  server = createServer((req, res) => {
    if (req.url === '/mermaid.min.js') {
      res.writeHead(200, {'content-type':'application/javascript'});
      res.end(mermaidScript);
      return;
    }
    const js = req.url === '/board.js';
    res.writeHead(200, {'content-type':js ? 'application/javascript' : 'text/html; charset=utf-8'});
    res.end(js ? script : html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + server.address().port;
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  browser = await chromium.launch({executablePath:process.env.WHITEBOARD_CHROME || (existsSync(chrome) ? chrome : undefined)});
});
after(async () => { await browser?.close(); server?.close(); });

async function send(page, type, fields = {}) {
  await page.evaluate(message => window.postMessage(JSON.stringify(message), '*'), {channel,type,...fields});
}
async function next(page,type) {
  const item = await page.waitForFunction(type => window.receipts.find(r => r.type === type || r.type === 'error'), type, {timeout:10000});
  const receipt = await item.jsonValue();
  assert.equal(receipt.type,type);
  await page.evaluate(type => window.receipts.splice(window.receipts.findIndex(r => r.type === type), 1), type);
  return receipt;
}
async function board(t, scene, {width = 840, height = 700, deviceScaleFactor = 1, dark = false, libraryHost, fileExport = false, previewFormat} = {}) {
  const page = await browser.newPage({viewport:{width,height},deviceScaleFactor});
  const errors = [];
  page.on('pageerror',err => errors.push(err.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors,[]); });
  if (libraryHost) await page.exposeFunction('libraryHost',libraryHost);
  await page.addInitScript(() => {
    window.receipts = [];
    window.nsh = {postMessage:raw => {
      const message = JSON.parse(raw);
      window.receipts.push(message);
      if (message.type === 'library' && window.libraryHost) {
        window.libraryHost(message).then(result => window.postMessage(JSON.stringify({
          channel:message.channel,type:'libraryResult',id:message.id,...result,
        }),'*'));
      }
    }};
  });
  await page.goto(url);
  await next(page,'ready');
  await send(page,'init',{scene,lang:'zh-CN',dark,libraryIO:!!libraryHost,fileExport,previewFormat,noteStyle:{paper:'wheat',border:'orange'}});
  await next(page,'mounted');
  await page.locator('canvas').first().waitFor();
  return page;
}
test('the whiteboard menu keeps drawing actions and omits Excalidraw social links', async t => {
  const page = await board(t, null);
  await page.getByTestId('main-menu-trigger').click();
  const menu = page.getByTestId('dropdown-menu');
  await menu.getByTestId('clear-canvas-button').waitFor();
  assert.equal(await menu.getByText('Excalidraw links', {exact:true}).count(), 0);
  assert.equal(await menu.locator('a[href*="github.com/excalidraw"], a[href*="x.com/excalidraw"], a[href*="discord.gg"]').count(), 0);
  assert.equal(await page.locator('.help-icon').isVisible(), false);
  await menu.getByTestId('help-menu-item').click();
  await page.locator('.HelpDialog').waitFor();
});

test('the Excalidraw drawing toolbar and shortcut edit the scene', async t => {
  const page = await board(t, null);
  const rectangle = page.getByTestId('toolbar-rectangle');
  await page.locator('.Shape').filter({has:rectangle}).click();
  assert.equal(await rectangle.isChecked(), true);
  await page.mouse.move(350,290);
  await page.mouse.down();
  await page.mouse.move(490,390,{steps:7});
  await page.mouse.up();
  const scene = JSON.parse((await next(page,'change')).scene);
  assert.equal(scene.elements.length,1);
  assert.equal(scene.elements[0].type,'rectangle');
  assert.equal(await page.getByTestId('toolbar-selection').isChecked(), true);
  await page.keyboard.press('o');
  assert.equal(await page.getByTestId('toolbar-ellipse').isChecked(), true);
});

test('the Excalidraw zoom and history controls remain available in the session editor', async t => {
  const page = await board(t, null);
  const zoom = page.locator('.reset-zoom-button');
  const undo = page.getByTestId('button-undo');
  const redo = page.getByTestId('button-redo');
  const initialZoom = (await zoom.innerText()).trim();
  await page.locator('.zoom-in-button').click();
  assert.notEqual((await zoom.innerText()).trim(), initialZoom);
  await zoom.click();
  assert.equal((await zoom.innerText()).trim(), initialZoom);
  assert.equal(await undo.isDisabled(), true);
  await send(page,'note');
  assert.ok(JSON.parse((await next(page,'change')).scene).elements.length > 0);
  await undo.click();
  assert.equal(JSON.parse((await next(page,'change')).scene).elements.length, 0);
  await redo.click();
  assert.ok(JSON.parse((await next(page,'change')).scene).elements.length > 0);
  assert.equal(await redo.isDisabled(), true);
});

test('browse, collect, import and reuse library items in another session', async t => {
  let stored = null, picked = null, revision = '', browsed = 0, saves = 0;
  const libraryHost = async ({action,content,revision:expected}) => {
    if (action === 'browse') { browsed++; return {}; }
    if (action === 'pick') return {content:picked};
    if (action === 'load') return {content:stored,revision};
    assert.equal(action,'save');
    assert.equal(expected,revision);
    stored = content;
    revision = String(++saves);
    return {};
  };
  const first = await board(t,null,{libraryHost,fileExport:true});
  const toggle = first.locator('.default-sidebar-trigger');
  await toggle.click();
  await first.locator('.library-menu-browse-button').click();
  assert.equal(browsed,1);
  await toggle.click();
  await send(first,'note');
  await next(first,'change');
  await toggle.click();
  await first.locator('.library-unit__dragger.library-unit__pulse').click();
  await first.waitForFunction(() => window.receipts.some(r => r.action === 'save'));
  const library = JSON.parse(stored);
  assert.equal(library.libraryItems.length,1);
  assert.equal(library.libraryItems[0].elements[0].type,'rectangle');
  await first.locator('.library-menu-dropdown-container .dropdown-menu-button').first().click();
  await first.getByTestId('lib-dropdown--export').click({timeout:3000});
  const file = await next(first,'exportFile');
  assert.ok(file.fileName.endsWith('.excalidrawlib'));
  assert.equal(JSON.parse(Buffer.from(file.base64,'base64')).libraryItems[0].id,library.libraryItems[0].id);
  await send(first,'exportResult',{id:file.id});

  const second = await board(t,null,{libraryHost});
  await second.locator('.default-sidebar-trigger').click();
  await second.locator('.library-unit__dragger[draggable="true"]').first().click();
  const inserted = JSON.parse((await next(second,'change')).scene);
  assert.equal(inserted.elements[0].type,'rectangle');
  assert.notEqual(inserted.elements[0].id,library.libraryItems[0].elements[0].id);

  const item = structuredClone(library.libraryItems[0]);
  item.id = 'fixture-library-item';
  item.elements[0].id = 'fixture-ellipse';
  item.elements[0].type = 'ellipse';
  picked = JSON.stringify({...library,libraryItems:[item]});
  if (!await second.locator('.layer-ui__library').isVisible()) await second.locator('.default-sidebar-trigger').click();
  await second.locator('.library-menu-dropdown-container .dropdown-menu-button').first().click();
  await second.getByTestId('lib-dropdown--load').click();
  await second.waitForFunction(() => window.receipts.some(r => r.action === 'save' && JSON.parse(r.content).libraryItems.length === 2));
  assert.ok(JSON.parse(stored).libraryItems.some(i => i.elements[0].type === 'ellipse'));
});

// Sample the composited output. Reading the underlying canvas would miss the
// very CSS inversion which used to turn a saved white background black.
async function visibleColor(page, x, y) {
  const pixel = await page.screenshot({clip:{x,y,width:1,height:1}});
  return page.evaluate(async base64 => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + base64;
    await img.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(img, 0, 0);
    return Array.from(ctx.getImageData(0,0,1,1).data.slice(0,3));
  }, pixel.toString('base64'));
}

test('changing the host appearance recolors the open editor without changing the drawing', async t => {
  const page = await board(t,JSON.stringify({type:'excalidraw',version:2,elements:[],files:{},appState:{viewBackgroundColor:'#bcdcf8'}}),{dark:true});
  await send(page,'note');
  await next(page,'change');
  await send(page,'attach',{scope:'selection'});
  const selection = (await next(page,'attachment')).scene;
  await page.locator('.default-sidebar-trigger').click();
  const surfaces = ['.App-toolbar-container .App-toolbar','.default-sidebar-trigger','.zoom-actions','.sidebar'];
  const colors = () => Promise.all(surfaces.map(selector =>
    page.locator(selector).evaluate(el => getComputedStyle(el).backgroundColor)));
  const dark = await colors();
  for (const isDark of [false,true]) {
    await send(page,'appearance',{dark:isDark});
    await page.waitForFunction(expected => document.documentElement.dataset.whiteboardChrome === expected,
      isDark ? 'dark' : 'light', {timeout:3000});
    const actual = await colors();
    actual.forEach((color,i) => {
      if (isDark) assert.equal(color,dark[i],surfaces[i]);
      else assert.ok(Number(color.match(/\d+/)[0]) > 200 && color !== dark[i],surfaces[i] + ' ' + color);
    });
    assert.deepEqual(await visibleColor(page,420,550),[188,220,248]);
    await send(page,'attach',{scope:'selection'});
    assert.equal((await next(page,'attachment')).scene,selection);
    assert.deepEqual(await page.evaluate(() => window.receipts.filter(r => r.type === 'change' || r.type === 'mounted')),[]);
  }
});

test('paper and swatches use scene colors in a dark host and survive reopening', async t => {
  const page = await board(t,null,{dark:true});
  const paper = () => visibleColor(page,640,530);
  assert.deepEqual(await paper(),[255,255,255]);
  const trigger = page.getByTestId('main-menu-trigger');
  await trigger.click();
  const colors = ['#ffffff','#ffdfad','#bfe8ce','#bcdcf8','#29364a'];
  const picks = page.getByTestId('dropdown-menu').locator('.color-picker__top-picks button');
  assert.deepEqual(await picks.evaluateAll(buttons => buttons.map(button => button.title)),colors);
  // Cycle back to white last so that each click changes the previous background.
  for (const color of [...colors.slice(1),colors[0]]) {
    const pick = page.getByTestId('color-top-pick-' + color);
    const swatch = await pick.boundingBox();
    const rgb = [...Buffer.from(color.slice(1),'hex')];
    assert.deepEqual(await visibleColor(page,Math.floor(swatch.x+8),Math.floor(swatch.y+8)),rgb);
    await pick.click();
    assert.equal(JSON.parse((await next(page,'change')).scene).appState.viewBackgroundColor,color);
    assert.deepEqual(await paper(),rgb);
  }
  await page.getByRole('button',{name:'画布背景',exact:true}).click();
  await page.locator('.color-picker-input').fill('19324a');
  const custom = (await next(page,'change')).scene;
  assert.equal(JSON.parse(custom).appState.viewBackgroundColor,'#19324a');
  assert.deepEqual(await paper(),[25,50,74]);
  const restored = await board(t,custom,{dark:false});
  assert.deepEqual(await visibleColor(restored,640,530),[25,50,74]);
  const toolbar = '.App-toolbar-container .App-toolbar';
  const surface = el => getComputedStyle(el).backgroundColor;
  assert.notEqual(await page.locator(toolbar).evaluate(surface),await restored.locator(toolbar).evaluate(surface));
});

for (const [width,height] of [[1100,700],[812,700],[734,700],[375,390],[320,700]]) {
  test(`whiteboard controls and their panels stay clear at ${width}×${height}`,async t => {
    const page = await board(t,null,{width,height,dark:true});
    const menu = page.getByTestId('main-menu-trigger');
    const tools = page.locator('.App-toolbar-container .App-toolbar');
    const library = page.locator('.default-sidebar-trigger');
    const [left,center,right] = await Promise.all([menu,tools,library].map(el => el.boundingBox()));
    const bottom = box => box.y + box.height;
    const inView = box => {
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && bottom(box) <= height + 1,JSON.stringify(box));
    };
    [left,center,right].forEach(inView);
    const compact = await page.locator('.excalidraw--mobile').count() > 0;
    if (!compact) {
      assert.equal(left.y,center.y);
      assert.equal(right.y,center.y);
      assert.equal(bottom(left),bottom(center));
      assert.equal(bottom(right),bottom(center));
      assert.ok(left.x + left.width < center.x && center.x + center.width < right.x);
    }
    async function panelBounds(locator) {
      await locator.waitFor();
      const box = await locator.boundingBox();
      inView(box);
      assert.ok(box.y >= bottom(center) + 4,JSON.stringify(box));
      if (compact) assert.ok(bottom(box) < left.y,JSON.stringify(box));
      return box;
    }
    await menu.click();
    await panelBounds(page.getByTestId('dropdown-menu'));
    await page.getByRole('button',{name:'画布背景',exact:true}).click();
    await panelBounds(page.locator('.focus-visible-none:has(.color-picker-content) > .Island'));
    await page.mouse.click(5,Math.round(height * 0.72));
    if (await page.getByTestId('dropdown-menu').isVisible()) await menu.click();
    const more = page.locator('.App-toolbar__extra-tools-trigger');
    await more.click();
    await panelBounds(page.locator('.App-toolbar__extra-tools-dropdown'));
    await more.click();
    await library.click();
    await panelBounds(page.locator('.sidebar'));
  });
}

test('main conversation board accepts an empty working file, handwriting and a selected region', async t => {
  const page = await board(t,null);
  await send(page,'attach',{scope:'selection'});
  await next(page,'empty');
  await send(page,'attach',{scope:'board'});
  const blank = await next(page,'attachment');
  assert.equal(blank.png,'');
  assert.deepEqual(JSON.parse(blank.scene).elements,[]);
  const canvas = page.locator('canvas.excalidraw__canvas.interactive');
  await canvas.click({position:{x:340,y:285}});
  await page.keyboard.press('p');
  await page.mouse.move(350,300);
  await page.mouse.down();
  await page.mouse.move(420,340,{steps:8});
  await page.mouse.up();
  await next(page,'change');
  await send(page,'attach',{scope:'board'});
  const drawing = await next(page,'attachment');
  assert.match(drawing.png,/^data:image\/png;base64,iVBOR/);
  const pen = JSON.parse(drawing.scene).elements.find(el => el.type === 'freedraw');
  assert.ok(pen?.points.length > 1);
  await page.mouse.move(520,420);
  await page.mouse.down();
  await page.mouse.move(600,460,{steps:8});
  await page.mouse.up();
  await send(page,'attach',{scope:'board'});
  assert.equal(JSON.parse((await next(page,'attachment')).scene).elements.length,2);
  await page.keyboard.press('v');
  await page.mouse.click(384,319);
  await send(page,'attach',{scope:'selection'});
  const selection = await next(page,'attachment');
  assert.deepEqual(JSON.parse(selection.scene).elements.map(el => el.id),[pen.id]);
});
test('Mermaid becomes connected editable objects and survives a restored conversation', async t => {
  const page = await board(t,null);
  await send(page,'mermaid',{id:'proposal',source:'flowchart LR\n  A[Research<br/>Notes] --> B[Design]'});
  assert.equal((await next(page,'inserted')).id,'proposal');
  await next(page,'change');
  await send(page,'attach',{scope:'board'});
  const first = await next(page,'attachment');
  const objects = JSON.parse(first.scene).elements;
  const arrow = objects.find(el => el.type === 'arrow');
  assert.ok(arrow?.startBinding?.elementId && arrow.endBinding?.elementId);
  assert.ok(objects.some(el => el.text === 'Research\nNotes'));
  assert.match(first.png,/^data:image\/png;base64,iVBOR/);
  const restored = await board(t,first.scene);
  await send(restored,'attach',{scope:'board'});
  const copy = JSON.parse((await next(restored,'attachment')).scene);
  assert.deepEqual(copy.elements.map(el => el.id),objects.map(el => el.id));
  assert.ok(copy.elements.some(el => el.originalText === 'Research\nNotes'));
  await send(restored,'attach',{scope:'selection'});
  await next(restored,'empty');
});

test('Chinese diagrams preview with offline fonts and send SVG and PNG exports to the host', async t => {
  const page = await board(t, null, {fileExport:true,previewFormat:'png'});
  const review = {id:'chinese',revisions:[],proposal:{summary:'架构',boardCreates:{
    mermaid:'flowchart LR\n A[用戶端] --> B[服務端]',
  }}};
  await send(page,'previewProposal',{review});
  const {picture} = await next(page,'previewed');
  assert.match(picture.src,/^data:image\/png;base64,iVBOR/);
  assert.ok(picture.width > 0 && picture.height > 0);
  assert.equal(await page.evaluate(() => window.receipts.some(r=>r.type==='change')),false);
  await send(page,'applyProposal',{review});
  await next(page,'applied');
  for (const format of ['SVG','PNG']) {
    await page.getByTestId('main-menu-trigger').click({timeout:3000});
    await page.getByTestId('dropdown-menu').getByText(/导出图片/).click({timeout:3000});
    await page.locator('.ImageExportModal__settings__buttons__button').filter({hasText:format}).click({timeout:3000});
    const file = await next(page,'exportFile');
    assert.ok(file.fileName.endsWith('.'+format.toLowerCase()));
    const bytes = Buffer.from(file.base64,'base64');
    if (format === 'PNG') assert.equal(bytes.readUInt32BE(),0x89504e47);
    else {
      const svg = bytes.toString();
      assert.ok(svg.includes('用戶端') && svg.includes('服務端'));
      const subset = readFileSync(new URL('../assets/Xiaolai-GB2312.woff2', import.meta.url)).toString('base64');
      assert.ok(svg.includes('Xiaolai') && svg.includes('data:font/woff2;base64,' + subset));
      assert.ok(await page.evaluate(async () => {
        const faces = await document.fonts.load('20px Xiaolai','用户端服务');
        // The SDK may also register a face for frequently used characters.
        return faces.some(face => face.unicodeRange.includes('U+4E00-9FFF')) &&
          faces.every(face => face.status === 'loaded');
      }));
    }
    await send(page,'exportResult',{id:file.id,cancelled:format === 'SVG'});
    const backdrop = page.locator('.Modal__background');
    await backdrop.click({position:{x:4,y:4},timeout:3000});
    await backdrop.waitFor({state:'hidden',timeout:3000});
  }
});

test('a sticky note keeps its editable bound text in a selection', async t => {
  const page = await board(t,null);
  await send(page,'note');
  await next(page,'change');
  assert.equal(await page.locator('.Toast').isVisible(),false);
  await page.locator('canvas.excalidraw__canvas.interactive').dblclick();
  const caption = page.locator('textarea.excalidraw-wysiwyg');
  await caption.fill('Clarify the launch criteria');
  await caption.press('Escape');
  await send(page,'attach',{scope:'selection'});
  const scene = JSON.parse((await next(page,'attachment')).scene);
  const paper = scene.elements.find(el => el.type === 'rectangle');
  const text = scene.elements.find(el => el.type === 'text');
  assert.equal(text.containerId,paper.id);
  assert.equal(text.originalText,'Clarify the launch criteria');
});

test('edits to existing elements preserve labels and reverse bindings, support undo and reject stale revisions', async t => {
  const page = await board(t,null);
  await send(page,'mermaid',{id:'initial',source:'flowchart LR\n A[Start] --> B[Design]\n C[Other]'});
  await next(page,'inserted');
  await send(page,'attach',{scope:'board'});
  const original = JSON.parse((await next(page,'attachment')).scene).elements;
  const module = label => original.find(el => el.originalText === label).containerId;
  const arrow = original.find(el => el.type === 'arrow');
  const review = {id:'review-one',revisions:original.map(el => [el.id,el.version,el.versionNonce]),proposal:{
    summary:'Rename design and reconnect',drawingEdits:[{id:module('Design'),text:'Review<br/>Design',shape:'ellipse'},
      {id:arrow.id,from:module('Start'),to:module('Other')}] }};
  await page.evaluate(() => { window.receipts = []; });
  await send(page,'previewProposal',{review,label:'Preview on whiteboard'});
  const preview = await next(page,'previewed');
  assert.equal(preview.id,review.id);
  assert.ok(preview.picture.width > 0 && preview.picture.height > 0);
  assert.match(preview.picture.src,/^data:image\/svg\+xml;base64,/);
  const svg = Buffer.from(preview.picture.src.split(',')[1],'base64').toString();
  assert.match(svg,/Review/);
  await send(page,'closePreview');
  assert.equal((await next(page,'previewClosed')).id,review.id);
  assert.equal(await page.evaluate(() => window.receipts.some(r => r.type === 'change' || r.type === 'applied')),false);
  await send(page,'attach',{scope:'board'});
  assert.deepEqual(JSON.parse((await next(page,'attachment')).scene).elements,original);
  await send(page,'previewProposal',{review,label:'Preview on whiteboard'});
  await next(page,'previewed');
  await send(page,'applyProposal',{review});
  const applied = JSON.parse((await next(page,'applied')).scene);
  assert.deepEqual(applied.openbitfunAppliedProposals,['review-one']);
  assert.equal(applied.elements.find(el => el.id === module('Design')).type,'ellipse');
  const revised = applied.elements.find(el => el.originalText === 'Review\nDesign');
  assert.equal(revised.containerId,module('Design'));
  assert.equal(revised.height, 2 * revised.fontSize * revised.lineHeight);
  assert.equal(applied.elements.find(el => el.id === arrow.id).endBinding.elementId,module('Other'));
  assert.ok(applied.elements.find(el => el.id === module('Other')).boundElements.some(ref => ref.id === arrow.id));
  assert.ok(!applied.elements.find(el => el.id === module('Design')).boundElements.some(ref => ref.id === arrow.id));
  await send(page,'applyProposal',{review:{...review,id:'another'}});
  await next(page,'stale');
  await page.locator('.excalidraw').focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await send(page,'attach',{scope:'board'});
  const undone = JSON.parse((await next(page,'attachment')).scene);
  assert.ok(undone.elements.some(el => el.originalText === 'Design'));
  const restored = await board(t,JSON.stringify(applied));
  await send(restored,'applyProposal',{review});
  await next(restored,'stale');
});

test('creates editable notes and bound arrows on an empty board in one proposal',async t => {
  const page = await board(t,null);
  await send(page,'applyProposal',{review:{id:'create',revisions:[],proposal:{summary:'Ideas',boardCreates:{
    notes:[{ref:'a',text:'First<br>note'},{ref:'b',text:'Next'}],arrows:[{from:'a',to:'b',label:'go<br>to'}]}}}});
  const scene = JSON.parse((await next(page,'applied')).scene);
  assert.equal(scene.elements.filter(el => el.type === 'rectangle').length,2);
  const arrow = scene.elements.find(el => el.type === 'arrow');
  assert.ok(scene.elements.some(el => el.text === 'First\nnote'));
  const label = scene.elements.find(el => el.originalText === 'go\nto');
  assert.equal(label.containerId,arrow.id);
  assert.ok(scene.elements.find(el => el.id === arrow.startBinding.elementId).boundElements.some(ref => ref.id === arrow.id));
});

test('a legacy Mermaid proposal can be previewed and added again after keyboard deletion', async t => {
  const review={id:'legacy-mermaid',revisions:[],proposal:{summary:'Ideas',boardCreates:{mermaid:'flowchart LR\n A[First] --> B[Next]'}}};
  const page=await board(t,null);
  await send(page,'applyProposal',{review});
  const original=JSON.parse((await next(page,'applied')).scene);
  await send(page,'applyProposal',{review});
  await next(page,'alreadyExists');
  // Historical legacy receipts generated random element IDs and did not tag the drawing.
  const untagged=original.elements.map(el=>({...el,customData:{},x:el.x+100}));
  const legacy=await board(t,JSON.stringify({...original,elements:untagged}));
  await send(legacy,'previewProposal',{review,label:'Preview'});
  await next(legacy,'previewed');
  await send(legacy,'applyProposal',{review});
  await next(legacy,'alreadyExists');
  await page.locator('.excalidraw').focus();
  await page.keyboard.press(process.platform==='darwin'?'Meta+a':'Control+a');
  await page.keyboard.press('Backspace');
  await send(page,'attach',{scope:'board'});
  assert.deepEqual(JSON.parse((await next(page,'attachment')).scene).elements,[]);
  await send(page,'previewProposal',{review,label:'Preview'});
  await next(page,'previewed');
  await send(page,'applyProposal',{review});
  const recovered=JSON.parse((await next(page,'applied')).scene);
  assert.equal(recovered.elements.length,original.elements.length);
  assert.ok(recovered.elements.some(el=>el.originalText==='Next'));
  assert.ok(recovered.elements.some(el=>el.startBinding && el.endBinding));
});

async function sceneWorker(t) {
  const mermaid = readFileSync(mermaidScriptPath, 'utf8');
  const script = readFileSync(boardScriptPath, 'utf8');
  const page=await browser.newPage();
  t.after(()=>page.close());
  return async function run(name,input,scene) {
    const request=Buffer.from(JSON.stringify({name,input,scene,sceneId:'fixture'})).toString('base64');
    await page.goto('about:blank');
    await page.setContent('<div hidden id="offline-scene-request">'+request+'</div>');
    await page.addScriptTag({content:mermaid});
    await page.addScriptTag({content:script});
    const value=await page.locator('#scene-result').textContent({timeout:12000});
    const result=JSON.parse(Buffer.from(value,'base64').toString());
    if(result.error) throw Error(result.error);
    return result;
  };
}

test('an external link on the drawing reaches the controller instead of being swallowed', async t => {
  const run = await sceneWorker(t);
  const made = await run('edit_scene_content', {add:[{
    type:'rectangle', x:0, y:0, width:240, height:120, link:'https://example.org/paper',
  }]}, {elements:[],files:{}});
  const page = await board(t, JSON.stringify(made.scene));
  // The 240x120 object is centred at (420,350); its external-link handle
  // is painted just outside the upper-right corner, as in the reported bug.
  await page.mouse.click(548,278);
  assert.equal((await next(page, 'openLink')).url, 'https://example.org/paper');
  assert.equal(page.url(), new URL(url).href);
});

test('handwritten labels fit on first paint when reopened or applied without entering text edit', async t => {
  const run = await sceneWorker(t);
  const labels = ['内置个人助理\nnative / 助理工作区 ID', '外部 Agent · ACP\npersonal / 配置 ID'];
  const {scene} = await run('edit_scene_content', {add:[
    ...labels.map((text, i) => ({type:'rectangle', x:200, y:140 + i*180, width:400, height:140,
      label:{text,fontSize:28,fontFamily:5}})),
    {type:'text', x:200, y:500, text:'Fixed width', width:380, autoResize:false},
  ]}, {elements:[],files:{}});
  // Older drawings saved the much narrower fallback metrics, with the same center.
  const legacy = structuredClone(scene);
  for (const el of legacy.elements.filter(el => el.containerId)) {
    el.x += (el.width - 190) / 2;
    el.width = 190;
  }
  const restored = await board(t, JSON.stringify(legacy), {deviceScaleFactor:2});
  const widths = await restored.evaluate(labels => {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = '28px Excalifont, Xiaolai, Segoe UI Emoji';
    if (!document.fonts.check(ctx.font, labels.join(''))) throw Error('Editor mounted before label fonts were ready');
    return labels.map(text => Math.max(...text.split('\n').map(line => ctx.measureText(line).width)));
  }, labels);
  function check(elements) {
    for (const [i,text] of labels.entries()) {
      const label = elements.find(el => el.text === text);
      const box = elements.find(el => el.id === label.containerId);
      assert.ok(Math.abs(label.width - widths[i]) < 0.1, `${text} needs ${widths[i]}, got ${label.width}`);
      assert.equal(label.x + label.width/2, box.x + box.width/2);
      assert.equal(box.width,400);
    }
    assert.equal(elements.find(el => el.originalText === 'Fixed width').width,380);
  }
  await send(restored,'attach',{scope:'board'});
  check(JSON.parse((await next(restored,'attachment')).scene).elements);
  assert.equal(await restored.evaluate(() => window.receipts.some(r => r.type === 'change')),false);
  const page = await board(t, null, {deviceScaleFactor:2});
  await send(page,'applyProposal',{review:{id:'labels',revisions:[],proposal:{scenePatch:{
    upsert:legacy.elements,fields:{},delete:[],order:legacy.elements.map(el => el.id),
  }}}});
  check(JSON.parse((await next(page,'applied')).scene).elements);
  check(scene.elements);
});

test('generated text uses measured typography and remeasures a font-only edit', async t => {
  const run = await sceneWorker(t);
  const made = await run('edit_scene_content', {add:[{
    type:'text', x:0, y:0, text:'研究图谱', fontSize:32, width:2200, height:80,
  }]}, {elements:[],files:{}});
  const title = made.scene.elements[0];
  assert.equal(title.fontFamily, 2);
  assert.equal(title.lineHeight, 1.25);
  assert.equal(title.height, 40);
  assert.ok(title.width < 200);
  // Reproduce an old draft carrying a line height inferred from a previous box.
  title.lineHeight = 80 / 24;
  const resized = await run('edit_scene_content', {update:[{id:title.id,fontSize:40}]}, made.scene);
  assert.equal(resized.scene.elements[0].lineHeight, 1.25);
  assert.equal(resized.scene.elements[0].height, 50);
  const spaced = await run('edit_scene_content', {update:[{id:title.id,lineHeight:1.5}]}, resized.scene);
  assert.equal(spaced.scene.elements[0].height, 60);
});

test('diagram line breaks are measured before converting nodes and connectors to editable text', async t => {
  const run = await sceneWorker(t);
  const first = 'Rust 会话后端', second = '保存图形产物与会话引用';
  const mermaid = 'flowchart TD\n A["' + first + '<br>' + second + '"] -->|加载<br/>或回放| B[结束]';
  const empty = {elements:[],files:{}};
  const generated = await run('create_mermaid_diagram', {mermaid,title:'白板<br/>数据流'}, empty);
  const title = generated.scene.elements.find(el => el.originalText === '白板\n数据流');
  assert.ok(title.y + title.height < generated.scene.elements.find(el => el.type === 'rectangle').y);
  const source = await run('get_diagram', {diagramId:generated.data.diagramId}, generated.scene);
  assert.equal(source.data.mermaid, mermaid);
  const revised = await run('create_mermaid_diagram', {
    replaceDiagramId:generated.data.diagramId, edits:[{find:'结束',replace:'完成'}],
  }, generated.scene);
  assert.equal(revised.data.bounds.y, generated.data.bounds.y);
  const literal = await run('create_mermaid_diagram', {mermaid:'flowchart LR\n A["&lt;br&gt;"]'}, empty);
  assert.ok(literal.scene.elements.some(el => el.text === '<br>'));
  const structured = await run('create_diagram', {
    nodes:[{id:'a',label:first+'\n'+second},{id:'b',label:'结束'}],
    edges:[{from:'a',to:'b',label:'加载<br />或回放'}],
  }, empty);
  for (const {scene, data} of [generated, structured]) {
    const arrow = scene.elements.find(el => el.type === 'arrow');
    const top = scene.elements.find(el => el.id === arrow.startBinding.elementId);
    const bottom = scene.elements.find(el => el.id === arrow.endBinding.elementId);
    const label = scene.elements.find(el => el.containerId === top.id);
    const edge = scene.elements.find(el => el.containerId === arrow.id);
    assert.equal(label.originalText, first+'\n'+second);
    assert.equal(label.text, label.originalText);
    assert.equal(edge.text, '加载\n或回放');
    for (const el of [label, edge]) assert.equal(el.height, 2 * el.fontSize * el.lineHeight);
    assert.ok(label.width < top.width && label.height < top.height);
    assert.ok(Math.abs(label.x + label.width / 2 - top.x - top.width / 2) < 1);
    assert.ok(Math.abs(label.y + label.height / 2 - top.y - top.height / 2) < 1);
    assert.ok(top.y + top.height < edge.y && edge.y + edge.height < bottom.y);
    assert.deepEqual(data.layoutIssues, []);
  }
});

test('editing line breaks resizes labels and their boxes before routing bound arrows', async t => {
  const run = await sceneWorker(t);
  const made = await run('edit_scene_content', {add:[
    {type:'rectangle',tempId:'a',x:0,y:0,width:120,height:40,label:'开始'},
    {type:'rectangle',tempId:'b',x:0,y:260,width:120,height:40},
    {type:'arrow',x:0,y:0,startBinding:{elementId:'a'},endBinding:{elementId:'b'},label:'下一步'},
    {type:'text',x:300,y:0,text:'备注<BR />详情'},
  ]}, {elements:[],files:{}});
  const note = made.scene.elements.find(el => el.type === 'text' && !el.containerId);
  assert.equal(note.text, '备注\n详情');
  assert.equal(note.height, note.fontSize * note.lineHeight * 2);
  const id = made.scene.elements[0].id;
  const resized = await run('edit_scene_content', {update:[{id,label:{text:'开始<br>执行<br/>完成'}}]}, made.scene);
  const label = resized.scene.elements.find(el => el.containerId === id);
  assert.equal(label.text, '开始\n执行\n完成');
  const edited = await run('edit_scene_content', {update:[{id:label.id,text:'开始<br />执行\n检查<br>完成'}]}, resized.scene);
  for (const [{scene, data}, lines] of [[resized, 3], [edited, 4]]) {
    const box = scene.elements.find(el => el.id === id);
    const text = scene.elements.find(el => el.id === label.id);
    const arrow = scene.elements.find(el => el.type === 'arrow');
    const edge = scene.elements.find(el => el.containerId === arrow.id);
    assert.equal(text.originalText, text.text);
    assert.equal(text.height, lines * text.fontSize * text.lineHeight);
    assert.ok(box.height > text.height && box.width > text.width);
    assert.equal(text.y + text.height / 2, box.y + box.height / 2);
    assert.equal(arrow.y, box.y + box.height + arrow.startBinding.gap);
    assert.equal(edge.y + edge.height / 2, arrow.y + arrow.height / 2);
    assert.deepEqual(data.layoutIssues, []);
  }
});

test('multiline text fits inside curved and slanted borders, including blank lines', async t => {
  const run = await sceneWorker(t);
  const {scene, data} = await run('edit_scene_content', {add:[
    {type:'diamond',x:0,y:0,width:100,height:60,label:'第一行<br><br />第三行'},
    {type:'ellipse',x:300,y:0,width:100,height:60,label:'第一行<br/><br>第三行'},
    {type:'text',x:0,y:250,text:'<b>code</b>\\n<branch>'},
  ]}, {elements:[],files:{}});
  for (const shape of scene.elements.filter(el => el.type !== 'text')) {
    const label = scene.elements.find(el => el.containerId === shape.id);
    assert.equal(label.text, '第一行\n\n第三行');
    assert.equal(label.height, 3 * label.fontSize * label.lineHeight);
    const u = label.width / shape.width, v = label.height / shape.height;
    assert.ok((shape.type === 'ellipse' ? Math.hypot(u, v) : u + v) < 1);
  }
  assert.ok(scene.elements.some(el => el.text === '<b>code</b>\\n<branch>'));
  assert.deepEqual(data.layoutIssues, []);
});

test('the final handwritten line widths reach the box, connector and tool result', async t => {
  const run = await sceneWorker(t);
  const {scene, data} = await run('edit_scene_content', {add:[
    {type:'rectangle',tempId:'a',x:0,y:0,width:100,height:40,
      label:{text:'内置个人助理<br>native / 助理工作区 ID',fontSize:28,fontFamily:5}},
    {type:'rectangle',tempId:'b',x:500,y:0,width:120,height:82},
    {type:'arrow',x:0,y:0,startBinding:{elementId:'a'},endBinding:{elementId:'b'}},
  ]}, {elements:[],files:{}});
  const [box,,arrow] = scene.elements;
  const text = scene.elements.find(el => el.containerId === box.id);
  assert.ok(text.width < box.width);
  assert.equal(text.x + text.width / 2, box.x + box.width / 2);
  assert.equal(arrow.x, box.x + box.width + arrow.startBinding.gap);
  assert.equal(data.added[0].width, box.width);
  assert.equal(data.added[2].x, arrow.x);
  assert.deepEqual(data.layoutIssues, []);
});

test('layout feedback catches rendered text collisions and arrows through unrelated labels', async t => {
  const run = await sceneWorker(t);
  const made = await run('edit_scene_content', {add:[
    {type:'text',x:0,y:0,text:'Title',fontSize:32},
    {type:'text',x:0,y:20,text:'Subtitle',fontSize:18},
    {type:'text',x:350,y:100,text:'Keep the arrow clear',fontSize:18},
    {type:'arrow',x:300,y:110,points:[[0,0],[400,0]]},
  ]}, {elements:[],files:{}});
  assert.ok(made.data.layoutIssues.some(i => i.type === 'text_overlap'));
  assert.ok(made.data.layoutIssues.some(i => i.type === 'arrow_text_overlap'));
  assert.equal(made.data.layoutStatus, 'needs_revision');
  // Existing scenes can have a small saved box but a much taller rendered line.
  const legacy = made.scene.elements[0];
  legacy.lineHeight = 3.3;
  legacy.height = 20;
  const checked = await run('check_scene_layout', {}, made.scene);
  assert.ok(checked.data.layoutIssues.some(i => i.type === 'text_metrics' && i.elementIds.includes(legacy.id)));
  assert.ok(checked.data.layoutIssues.some(i => i.type === 'text_overlap'));
});

test('generated bound arrows use facing ports, gaps and orthogonal routes', async t => {
  const run = await sceneWorker(t);
  const made = await run('edit_scene_content', {add:[
    {type:'rectangle',tempId:'top',x:0,y:0,width:200,height:100},
    {type:'rectangle',tempId:'bottom',x:40,y:240,width:200,height:100},
    {type:'arrow',x:0,y:0,startBinding:{elementId:'top',gap:8},endBinding:{elementId:'bottom',gap:8}},
  ]}, {elements:[],files:{}});
  const arrow = made.scene.elements.find(e => e.type === 'arrow');
  assert.equal(arrow.elbowed, true);
  assert.deepEqual(arrow.startBinding.fixedPoint, [0.5,1]);
  assert.deepEqual(arrow.endBinding.fixedPoint, [0.5,0]);
  assert.equal(arrow.y, 108);
  assert.equal(arrow.y + arrow.points.at(-1)[1], 232);
  for (let i=1; i<arrow.points.length; i++) {
    assert.ok(arrow.points[i][0] === arrow.points[i-1][0] || arrow.points[i][1] === arrow.points[i-1][1]);
  }
  const changed = await run('edit_scene_content', {update:[{
    id:arrow.id,label:{text:'next'},startBinding:{elementId:arrow.startBinding.elementId,fixedPoint:[1,0.5]},
  }]}, made.scene);
  const elbow = changed.scene.elements.find(e => e.id === arrow.id);
  const label = changed.scene.elements.find(e => e.containerId === arrow.id);
  const cx = label.x + label.width / 2 - elbow.x, cy = label.y + label.height / 2 - elbow.y;
  assert.ok(elbow.points.some((p, i) => i && (
    p[0] === elbow.points[i-1][0] && Math.abs(cx-p[0]) < 0.01 ||
    p[1] === elbow.points[i-1][1] && Math.abs(cy-p[1]) < 0.01
  )), 'the connector label stays on a segment, not in the empty corner');
});

test('an existing chat drawing can be previewed and repeated application reports its presence without writing',async t=>{
  const run=await sceneWorker(t), page=await board(t,null);
  const original={elements:[],files:{}};
  const edit=await run('edit_scene_content',{add:[
    {tempId:'a',type:'rectangle',x:0,y:0,label:{text:'Auth Flow'}},
    {tempId:'b',type:'ellipse',x:320,y:0,label:{text:'Client'}},
    {type:'arrow',x:0,y:0,startBinding:{elementId:'a'},endBinding:{elementId:'b'}}
  ]},original);
  const [box,client,arrow]=edit.data.added;
  assert.equal(edit.scene.elements.find(e=>e.id===box.labelId).text,'Auth Flow');
  const change=await run('edit_scene_content',{update:[
    {id:box.id,label:{text:'Login'}},{id:arrow.id,startBinding:{elementId:client.id},endBinding:{elementId:box.id}}
  ]},edit.scene);
  assert.equal(change.scene.elements.find(el=>el.id===box.labelId).text,'Login');
  assert.equal(change.scene.elements.find(el=>el.id===arrow.id).startBinding.elementId,client.id);
  const result=await run('create_mermaid_diagram',{mermaid:'flowchart LR\n A[Client] --> B[Host]'},change.scene);
  assert.ok(result.data.diagramId);
  const screenshot=await run('take_screenshot',{elementIds:result.data.elementIds},result.scene);
  assert.equal(Buffer.from(screenshot.image,'base64').readUInt32BE(0),0x89504e47);
  await assert.rejects(run('edit_scene_content',{sceneVersion:-1,delete:[box.id]},result.scene),/conflict/);
  const review={id:'native-scene-patch',revisions:[],proposal:{summary:'Draw authentication',scenePatch:{
    upsert:result.scene.elements,fields:{},delete:[],order:result.scene.elements.map(e=>e.id),files:{}}}};
  await send(page,'applyProposal',{review}); const saved=JSON.parse((await next(page,'applied')).scene);
  assert.deepEqual(saved.elements.map(e=>e.id),result.scene.elements.map(e=>e.id));
  assert.ok(saved.elements.find(e=>e.id===box.id).boundElements.some(ref=>ref.id===arrow.id));
  assert.ok((await run('get_diagram',{diagramId:result.data.diagramId},saved)).data.mermaid.includes('Host'));
  await send(page,'previewProposal',{review,label:'Preview'});
  await next(page,'previewed');
  await send(page,'attach',{scope:'board'});
  assert.deepEqual(JSON.parse((await next(page,'attachment')).scene).elements,saved.elements);
  await page.evaluate(()=>{window.receipts=[];});
  await send(page,'applyProposal',{review});
  assert.equal((await next(page,'alreadyExists')).id,review.id);
  assert.equal(await page.evaluate(()=>window.receipts.some(r=>r.type==='change'||r.type==='applied')),false);
  await send(page,'attach',{scope:'board'});
  assert.deepEqual(JSON.parse((await next(page,'attachment')).scene).elements,saved.elements);
  const survivor={...saved.elements.find(el=>el.id===box.id),x:315,boundElements:[]};
  const partial=await board(t,JSON.stringify({...saved,elements:[survivor]}));
  await send(partial,'applyProposal',{review});
  await next(partial,'alreadyExists');
  await send(partial,'attach',{scope:'board'});
  const remaining=JSON.parse((await next(partial,'attachment')).scene).elements;
  assert.deepEqual(remaining.map(el=>[el.id,el.x]),[[survivor.id,survivor.x]]);
});

test('a historical drawing can be restored after deletion and clearing a board that originally had other content',async t=>{
  const page=await board(t,null);
  await send(page,'note');
  await next(page,'change');
  await send(page,'attach',{scope:'board'});
  const [base]=JSON.parse((await next(page,'attachment')).scene).elements;
  const element={...base,id:'from-chat',x:base.x+360};
  const review={id:'restore-drawing',revisions:[[base.id,base.version,base.versionNonce]],proposal:{
    summary:'Draw a module',scenePatch:{upsert:[element],fields:{},delete:[],order:[base.id,element.id],files:{}},
  }};
  await send(page,'applyProposal',{review});
  const first=JSON.parse((await next(page,'applied')).scene);
  assert.equal(first.elements.length,2);
  // Reopen a saved canvas with the chat drawing manually deleted and the original note edited.
  const retained={...base,x:base.x+15,version:base.version+1};
  const reopened=await board(t,JSON.stringify({...first,elements:[retained]}));
  await send(reopened,'previewProposal',{review,label:'Preview'});
  await next(reopened,'previewed');
  await send(reopened,'applyProposal',{review});
  const restored=JSON.parse((await next(reopened,'applied')).scene);
  assert.equal(restored.elements.length,2);
  assert.equal(restored.elements.find(el=>el.id===base.id).x,retained.x);
  assert.ok(restored.elements.some(el=>el.id===element.id));
  await reopened.getByTestId('main-menu-trigger').click();
  await reopened.getByTestId('clear-canvas-button').click();
  await reopened.locator('.Dialog .Dialog__action-button--danger, .Dialog button[type=submit]').first().click({timeout:2500});
  await send(reopened,'attach',{scope:'board'});
  assert.deepEqual(JSON.parse((await next(reopened,'attachment')).scene).elements,[]);
  await send(reopened,'previewProposal',{review,label:'Preview'});
  await next(reopened,'previewed');
  await send(reopened,'applyProposal',{review});
  const afterClear=JSON.parse((await next(reopened,'applied')).scene);
  assert.equal(afterClear.elements.length,1);
  assert.equal(afterClear.elements[0].id,element.id);
  // The drawing remains usable even if the saved canvas and its applied receipt are both gone.
  const blank=await board(t,null);
  await send(blank,'applyProposal',{review});
  assert.equal(JSON.parse((await next(blank,'applied')).scene).elements.length,1);
  // An actual edit to that lost base element still needs its original revision.
  const edit={...review,id:'edit-base',proposal:{summary:'Move note',scenePatch:{
    upsert:[retained],fields:{[base.id]:['x']},delete:[],order:[base.id],files:{},
  }}};
  await send(blank,'applyProposal',{review:edit});
  await next(blank,'stale');
});

test('local generator tools create, transform, inspect and remove real editable content',async t=>{
  const run=await sceneWorker(t);
  let scene={elements:[],files:{}};
  async function use(name,input){const r=await run(name,input,scene);scene=r.scene ?? scene;return r.data;}
  const {frameId}=await use('create_slide',{name:'Research'});
  const notes=await use('create_sticky_notes',{frameId,clusters:[{title:'Ideas',notes:['Explore','Review'],color:'green'}]});
  assert.equal(notes.added.filter(e=>e.type==='stickynote').length,2);
  const {tableId}=await use('create_table',{columns:['A','B'],rows:[['a','b']]});
  await use('transform_elements',{tableId,operations:[{type:'move',dx:120,dy:50}]});
  const {chartId}=await use('create_chart',{type:'column',categories:['First','Second'],series:[{values:[-1,3]}]});
  await use('create_chart',{replaceChartId:chartId,type:'line',categories:['First','Second'],series:[{values:[2,4]}]});
  const mindmap=await use('create_mermaid_diagram',{mermaid:'mindmap\n  root((Ideas))\n    First\n      Details\n    Second'});
  const tree=scene.elements.filter(e=>mindmap.elementIds.includes(e.id));
  assert.equal(tree.filter(e=>e.type==='arrow' && e.startBinding && e.endBinding).length,3);
  assert.equal(tree.filter(e=>e.type==='text' && e.containerId).length,4);
  const semantic=await use('create_diagram',{nodes:[{id:'a',label:'Start'},{id:'b',kind:'decision',label:'Ready?'}],edges:[{from:'a',to:'b'}]});
  assert.equal((await use('get_diagram',{diagramId:semantic.diagramId})).nodes.length,2);
  const img=await use('add_image',{url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQIHWP4DwQACfsD/QBj26cAAAAASUVORK5CYII='});
  assert.equal(scene.files[img.fileId].mimeType,'image/png');
  await use('set_slide_animations',{frameId,steps:[{elementIds:[notes.added[1].id],effect:'fade'}]});
  const copy=await use('duplicate_slide',{frameId});
  await use('update_slide',{frameId:copy.frameId,name:'Copy'});
  assert.equal((await use('list_slides',{})).slides.length,2);
  await use('delete_slide',{frameId:copy.frameId});
  assert.equal((await use('compose_slides',{slides:[{title:'A',bullets:['one']},{title:'B',body:'two'}]})).slides.length,2);
  assert.ok(Array.isArray((await use('check_scene_layout',{frameId})).layoutIssues));
});
