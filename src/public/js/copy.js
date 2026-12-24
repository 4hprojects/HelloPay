// Copy buttons: <button data-copy="text"><svg/><span>Copy</span></button>
document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-copy]');
  if (!button) {
    return;
  }
  const label = button.querySelector('span');
  const original = button.dataset.label ?? label.textContent;
  button.dataset.label = original;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    label.textContent = 'Copied';
  } catch {
    label.textContent = 'Select the text to copy it';
  }
  label.setAttribute('role', 'status');
  setTimeout(() => {
    label.textContent = original;
  }, 2500);
});
