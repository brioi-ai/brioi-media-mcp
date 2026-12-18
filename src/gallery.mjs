export const GALLERY_RESOURCE_URI = 'ui://brioi/media-card-v1.html'
export const GALLERY_MIME_TYPE = 'text/html;profile=mcp-app'

export const GALLERY_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Brioi 媒体预览</title>
<style>
  :root { color-scheme: light dark; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  body { margin: 0; padding: 2px 0; }
  header { display: flex; align-items: baseline; justify-content: space-between; padding: 6px 2px 10px; gap: 12px; }
  header strong { font-weight: 600; letter-spacing: -0.01em; }
  small { opacity: 0.7; font-size: 12px; }
  #grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  button.card { display: grid; position: relative; cursor: zoom-in; border: 0; padding: 0; background: transparent; text-align: left; }
  button.card:only-child, button.card.zoom { grid-column: 1 / -1; }
  button.card.zoom { cursor: zoom-out; }
  img { display: block; width: 100%; height: 100%; max-height: 460px; object-fit: contain; background: rgba(128, 128, 128, 0.08); border-radius: 12px; }
  button.card.zoom img { max-height: 760px; }
  span.badge { position: absolute; bottom: 10px; left: 10px; background: rgba(17, 20, 24, 0.78); color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 12px; }
  p.note { grid-column: 1 / -1; margin: 0; overflow-wrap: anywhere; font-size: 13px; opacity: 0.85; }
  @media (max-width: 340px) { #grid { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main>
  <header><strong>Brioi Media</strong><small id="status">准备预览…</small></header>
  <section id="grid" aria-live="polite"></section>
</main>
<script>
  const grid = document.querySelector('#grid');
  const statusText = document.querySelector('#status');
  const main = document.querySelector('main');
  const send = (message) => parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  let observer;

  function render(result) {
    const content = Array.isArray(result?.content) ? result.content : [];
    const images = content.filter((c) => c && c.type === 'image' && typeof c.data === 'string' && c.data.length > 0);
    const text = content.find((c) => c && c.type === 'text')?.text || '';
    grid.replaceChildren();
    if (images.length === 0) {
      statusText.textContent = '已保存到本机';
      const p = document.createElement('p');
      p.className = 'note';
      p.textContent = text || '任务已完成，请查看下方保存路径或播放链接。';
      grid.append(p);
      return;
    }
    images.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.className = 'card';
      const img = document.createElement('img');
      const mime = item.mimeType || 'image/jpeg';
      img.src = 'data:' + mime + ';base64,' + item.data;
      img.alt = '第 ' + (idx + 1) + ' 张';
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '第 ' + (idx + 1) + ' 张';
      btn.append(img, badge);
      if (images.length > 1) {
        btn.onclick = () => btn.classList.toggle('zoom');
      } else {
        btn.disabled = true;
      }
      grid.append(btn);
    });
    statusText.textContent = images.length > 1 ? images.length + ' 张 · 点击放大' : '原图已自动保存';
  }

  addEventListener('message', (event) => {
    const msg = event.data;
    if (event.source !== parent || msg?.jsonrpc !== '2.0') return;
    if (!observer && msg.id === 1 && msg.result) {
      send({ method: 'ui/notifications/initialized', params: {} });
      observer = new ResizeObserver(() => {
        send({ method: 'ui/notifications/size-changed', params: { height: main.offsetHeight, width: main.offsetWidth } });
      });
      observer.observe(main);
    } else if (msg.method === 'ui/notifications/tool-result') {
      render(msg.params);
    } else if (msg.method === 'ui/resource-teardown') {
      observer?.disconnect();
      grid.replaceChildren();
      send({ id: msg.id, result: {} });
    }
  });

  send({
    id: 1,
    method: 'ui/initialize',
    params: {
      appInfo: { name: 'brioi-media-gallery', version: '1.0.0' },
      appCapabilities: {},
      protocolVersion: '2026-01-26',
    },
  });
</script>
</body>
</html>`

export function registerGalleryResource(server) {
  server.registerResource(
    'brioi-media-gallery',
    GALLERY_RESOURCE_URI,
    { mimeType: GALLERY_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: GALLERY_RESOURCE_URI,
          mimeType: GALLERY_MIME_TYPE,
          text: GALLERY_HTML,
        },
      ],
    }),
  )
}
