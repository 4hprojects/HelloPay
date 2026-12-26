// Progressive enhancement: every step also works without this file.
const live = document.getElementById('live');

// Stop double submits. The server also handles repeats safely.
for (const form of document.querySelectorAll('form[data-once]')) {
  form.addEventListener('submit', () => {
    form.querySelector('[type="submit"]').disabled = true;
  });
}
// Restore buttons when the browser shows this page again from its cache.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    window.location.reload();
  }
});

// Show how long the customer still has. The server decides; a wrong clock on the phone changes only this text.
const deadline = document.querySelector('[data-deadline]');
if (deadline) {
  const show = () => {
    const minutes = Math.ceil((new Date(deadline.dataset.deadline) - Date.now()) / 60_000);
    deadline.textContent = minutes > 0 ? ` ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} left` : ' Time is up. If you paid, send your proof.';
  };
  show();
  setInterval(show, 10_000);
}

const form = document.getElementById('proof-form');
if (form) {
  const file = form.elements.proof;
  const reference = form.elements.reference;
  const submit = form.querySelector('[type="submit"]');
  const label = submit.querySelector('span');
  const preview = document.getElementById('preview');
  const errorBox = document.getElementById('proof-error');
  const progress = document.getElementById('progress');
  const bar = document.getElementById('progress-bar');
  let previewUrl = null;

  const showError = (message, field) => {
    const paragraph = document.createElement('p');
    paragraph.className = 'field-error';
    paragraph.setAttribute('role', 'alert');
    paragraph.textContent = message;
    errorBox.replaceChildren(paragraph);
    for (const input of [file, reference]) {
      input.toggleAttribute('aria-invalid', false);
    }
    field?.setAttribute('aria-invalid', 'true');
    (field ?? errorBox).focus();
  };

  const showPreview = () => {
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
    const chosen = file.files[0];
    preview.hidden = !chosen;
    if (chosen) {
      previewUrl = URL.createObjectURL(chosen);
      preview.querySelector('img').src = previewUrl;
      document.getElementById('preview-name').textContent = chosen.name;
    }
  };

  file.addEventListener('change', showPreview);
  document.getElementById('preview-remove').addEventListener('click', () => {
    file.value = '';
    showPreview();
    file.focus();
  });

  const setBusy = (busy) => {
    submit.disabled = busy;
    progress.hidden = !busy;
    label.textContent = busy ? 'Sending proof' : 'Send proof';
    if (busy) {
      bar.value = 0;
      live.textContent = 'Sending your proof';
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const chosen = file.files[0];
    if (reference.value.trim().length < 4) {
      showError('Enter the transaction reference from your receipt: 4 to 64 letters or digits.', reference);
      return;
    }
    if (!chosen) {
      showError('Choose a screenshot of your receipt.', file);
      return;
    }
    if (chosen.size > Number(form.dataset.maxBytes)) {
      showError('That image is too large. Choose a smaller one.', file);
      return;
    }

    errorBox.replaceChildren();
    const request = new XMLHttpRequest(); // fetch cannot report upload progress
    request.open('POST', form.action);
    request.setRequestHeader('Accept', 'application/json');
    request.responseType = 'json';
    request.timeout = 120_000;
    request.upload.addEventListener('progress', (item) => {
      if (item.lengthComputable) {
        bar.value = Math.round((item.loaded / item.total) * 100);
      }
    });
    const failed = () => {
      setBusy(false);
      showError('The connection dropped. Your details are still here. Send the proof again; you will not be charged.');
    };
    request.addEventListener('error', failed);
    request.addEventListener('timeout', failed);
    request.addEventListener('load', () => {
      if (request.status === 201) {
        window.location.reload();
        return;
      }
      setBusy(false);
      const code = request.response?.error?.code ?? '';
      const field = code.startsWith('REFERENCE') ? reference : code.includes('IMAGE') ? file : null;
      showError(request.response?.error?.message ?? 'Something went wrong. Try again shortly.', field);
    });
    const data = new FormData(form); // collect before the button is disabled
    setBusy(true);
    request.send(data);
  });
}

// While a proof is being checked, watch for a new result.
const page = document.querySelector('[data-poll]');
if (page) {
  let delay = 15_000;
  const poll = async () => {
    if (!document.hidden) {
      try {
        const response = await fetch(page.dataset.poll, { headers: { Accept: 'application/json' } });
        if (response.ok) {
          const { version } = await response.json();
          if (String(version) !== page.dataset.version) {
            live.textContent = 'Your payment status changed. Updating the page.';
            setTimeout(() => window.location.reload(), 1000);
            return;
          }
        }
      } catch {
        // Offline: keep the current page and try again later.
      }
      delay = Math.min(delay * 1.5, 120_000);
    }
    setTimeout(poll, delay);
  };
  setTimeout(poll, delay);
}
