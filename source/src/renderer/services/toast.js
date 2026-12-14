// A short message at the bottom of the window, optionally with one action
// ("Undo"). Only one is shown at a time: a new one replaces the previous.

import { escapeHtml } from './format.js';

let current = null;

export function hideToast() {
  if (!current) return;
  clearTimeout(current.timer);
  current.element.remove();
  current = null;
}

export function showToast(message, { actionLabel = '', onAction = null, duration = 6000, kind = '' } = {}) {
  hideToast();
  const element = document.createElement('div');
  element.className = `toast ${kind}`.trim();
  element.setAttribute('role', 'status');
  element.innerHTML = `
    <span class="toast-message">${escapeHtml(message)}</span>
    ${actionLabel ? `<button class="toast-action">${escapeHtml(actionLabel)}</button>` : ''}
    <button class="toast-close" title="Dismiss">&times;</button>
  `;
  document.body.appendChild(element);

  const entry = { element, timer: setTimeout(() => current === entry && hideToast(), duration) };
  current = entry;

  element.querySelector('.toast-close').addEventListener('click', hideToast);
  element.querySelector('.toast-action')?.addEventListener('click', () => {
    hideToast();
    onAction?.();
  });
}
