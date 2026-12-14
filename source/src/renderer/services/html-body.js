// Shows the HTML of an e-mail in an <iframe sandbox>, isolated from the app
// document — the technique webmail uses. The e-mail keeps its own styles,
// tables and fonts without leaking CSS into the app, and it can do nothing:
//
//   - the sandbox has no "allow-scripts" and no "allow-forms";
//   - a Content-Security-Policy inside the frame forbids every network load
//     except images, and those only when asked for;
//   - links don't navigate: a click is handed to the app.

// Anything in the markup that would fetch something from the sender's server
// just by being displayed. That fetch is how a sender learns that — and when,
// and from which IP address — the message was opened.
const REMOTE_CONTENT = /<img\b[^>]*?\bsrc\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\/|\bbackground\s*=\s*["']?\s*(?:https?:)?\/\//i;

export function hasRemoteContent(html) {
  return REMOTE_CONTENT.test(String(html || ''));
}

// Defense in depth — the sandbox and the policy already make these inert:
// scripts, a <base> that would re-point every link, and a <meta refresh> that
// would take the frame to another page.
function neutralize(html) {
  return String(html || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh[^>]*>/gi, '')
    .replace(/<(iframe|frame|object|embed|applet)\b[\s\S]*?(<\/\1\s*>|$)/gi, '');
}

function frameDocument(html, allowRemoteImages) {
  const images = allowRemoteImages ? 'data: https: http:' : 'data:';
  // The app is dark, but HTML e-mail is designed for a light background — the
  // frame is a white "sheet of paper".
  // <base target="_blank">: until the click handler below is in place, a link
  // would open a new window — which the sandbox forbids — instead of loading
  // the site inside the frame.
  return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${images}; style-src 'unsafe-inline'; font-src data:">
<style>
  html, body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #212121; background: #ffffff; }
  body { padding: 14px 16px; overflow-wrap: anywhere; }
  img { max-width: 100%; height: auto; }
  table { max-width: 100%; }
  pre { white-space: pre-wrap; }
  a { color: #1976d2; }
</style></head><body>${neutralize(html)}</body></html>`;
}

// options:
//   allowRemoteImages  load images from the web (default: blocked)
//   zoom               initial zoom factor
//   loadInlineImages   async () => ({ contentId: dataUrl }) — for "cid:" images
//   onLinkClick(href), onLinkHover(href | null), onKeydown(event)
//
// Returns the iframe, with `_applyZoom(z)` to change the zoom in place.
export function renderHtmlBody(host, html, options = {}) {
  const { allowRemoteImages = false, zoom = 1, loadInlineImages, onLinkClick, onLinkHover, onKeydown } = options;

  const iframe = document.createElement('iframe');
  iframe.className = 'detail-body-frame';
  // allow-same-origin lets the app read the frame (to size it and to catch
  // clicks); without allow-scripts the content itself can't use that.
  iframe.setAttribute('sandbox', 'allow-same-origin');
  iframe.setAttribute('title', 'E-mail body');
  host.replaceWith(iframe);

  let currentZoom = zoom;
  iframe._applyZoom = (z) => {
    currentZoom = z;
  };

  // Wired as soon as the markup is parsed — not on "load", which waits for
  // every image: a slow one would leave the links unguarded meanwhile.
  let wired = false;
  const wire = () => {
    const idoc = iframe.contentDocument;
    if (wired || !idoc || !idoc.body || idoc.URL !== 'about:srcdoc' || idoc.readyState === 'loading') return false;
    wired = true;

    const resize = () => {
      iframe.style.height = `${idoc.documentElement.scrollHeight}px`;
    };

    iframe._applyZoom = (z) => {
      currentZoom = z;
      idoc.documentElement.style.zoom = z;
      resize();
    };
    iframe._applyZoom(currentZoom);

    idoc.querySelectorAll('img').forEach((img) => {
      img.addEventListener('load', resize);
      img.addEventListener('error', resize);
    });

    // Images that travel inside the message ("cid:") are fetched from the
    // mail API on demand and swapped in.
    const embedded = [...idoc.querySelectorAll('img[src^="cid:" i]')];
    if (embedded.length > 0 && loadInlineImages) {
      loadInlineImages()
        .then((images) => {
          for (const img of embedded) {
            const contentId = decodeURIComponent(img.getAttribute('src').slice(4)).replace(/^<|>$/g, '');
            if (images?.[contentId]) img.src = images[contentId];
          }
          resize();
        })
        .catch(() => {});
    }

    idoc.addEventListener('click', (e) => {
      const link = e.target.closest?.('a[href]');
      if (!link) return;
      e.preventDefault();
      const href = link.getAttribute('href') || '';
      // An in-page anchor: scroll to it instead of leaving.
      if (href.startsWith('#')) {
        idoc.getElementById(href.slice(1))?.scrollIntoView({ block: 'nearest' });
        return;
      }
      onLinkClick?.(link.href);
    });

    if (onLinkHover) {
      idoc.addEventListener('mouseover', (e) => {
        const link = e.target.closest?.('a[href]');
        onLinkHover(link && !link.getAttribute('href').startsWith('#') ? link.href : null);
      });
      idoc.addEventListener('mouseleave', () => onLinkHover(null));
    }

    // Keyboard shortcuts keep working with the focus inside the message.
    if (onKeydown) idoc.addEventListener('keydown', onKeydown);
    return true;
  };

  iframe.addEventListener('load', () => {
    wire();
    iframe._applyZoom(currentZoom); // the final height, images included
  });
  iframe.srcdoc = frameDocument(html, allowRemoteImages);

  // A timer, not requestAnimationFrame: that one stops while the window is
  // hidden or minimized.
  const poll = () => {
    if (wired || !iframe.isConnected) return;
    if (!wire()) setTimeout(poll, 15);
  };
  setTimeout(poll, 0);
  return iframe;
}
