/* Render the composition without camera transforms, selection, or canvas controls. */
(function (root) {
  'use strict';

  function exportFrame(objects, bounds) {
    const box = bounds(objects);
    if (!box) throw new Error('Add something to the board before exporting.');
    const width = box.right - box.x + 48, height = box.bottom - box.y + 48;
    if (!Number.isFinite(width) || !Number.isFinite(height)) throw new Error('This board is too large to export.');
    // Cap the longest edge and total pixels to fit browser canvas memory limits.
    const scale = Math.min(2, 4096 / Math.max(width, height), Math.sqrt(12_000_000 / width / height));
    return { x: box.x - 24, y: box.y - 24, width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale)), scale };
  }

  function drawLabel(ctx, text, width, height) {
    // Use the workspace's top-aligned 24px text and keep labels inside their bounds.
    ctx.font = '24px system-ui, sans-serif';
    ctx.fillStyle = '#172037';
    ctx.textBaseline = 'top';
    let y = 0;
    for (const paragraph of text.split('\n')) {
      let line = '';
      for (const token of paragraph.match(/\s+|\S+/gu) || []) {
        if (line && ctx.measureText(line + token).width > width) {
          ctx.fillText(line, 0, y);
          y += 29;
          line = '';
          if (y >= height) return;
        }
        // Split an oversized word only when it won't fit on an empty line.
        if (ctx.measureText(token).width > width) {
          for (const char of token) {
            if (line && ctx.measureText(line + char).width > width) {
              ctx.fillText(line, 0, y);
              y += 29;
              line = '';
              if (y >= height) return;
            }
            line += char;
          }
        } else line += token;
      }
      ctx.fillText(line, 0, y);
      y += 29;
      if (y >= height) return;
    }
  }

  async function render(board) {
    const { x, y, width, height, scale } = exportFrame(board.objects, root.BoardCore.bounds);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('This browser could not create the export.');
    ctx.fillStyle = '#f3f3f1';
    ctx.fillRect(0, 0, width, height);
    const assets = new Map(board.assets.map(asset => [asset.key, asset]));
    let missing = 0;
    // Iterate in board stacking order and decode one image at a time to bound memory.
    for (const object of board.objects) {
      ctx.save();
      ctx.setTransform(scale, 0, 0, scale, (object.x - x) * scale, (object.y - y) * scale);
      ctx.beginPath();
      ctx.rect(0, 0, object.width, object.height);
      ctx.clip();
      if (object.type === 'swatch') {
        ctx.fillStyle = object.color;
        ctx.fillRect(0, 0, object.width, object.height);
      } else if (object.type === 'text') drawLabel(ctx, object.text, object.width, object.height);
      else {
        try {
          const asset = assets.get(object.asset_key);
          if (!asset) throw new Error('Image unavailable');
          const image = new Image();
          image.src = asset.file_url;
          await image.decode();
          ctx.drawImage(image, 0, 0, object.width, object.height);
        } catch {
          missing++;
          ctx.fillStyle = '#e2e2df';
          ctx.fillRect(0, 0, object.width, object.height);
          drawLabel(ctx, 'Image unavailable', object.width, object.height);
        }
      }
      ctx.restore();
    }
    return { canvas, missing };
  }

  function imageToPdf(jpeg, width, height) {
    const scale = Math.min(1, 1440 / Math.max(width, height));
    const pageWidth = Number((width * scale).toFixed(3));
    const pageHeight = Number((height * scale).toFixed(3));
    const encoder = new TextEncoder(), chunks = [], offsets = [0];
    let size = 0;
    const append = value => {
      const bytes = typeof value === 'string' ? encoder.encode(value) : value;
      chunks.push(bytes);
      size += bytes.byteLength;
    };
    const object = (start, bytes) => {
      const id = offsets.length;
      offsets.push(size);
      append(`${id} 0 obj\n${start}\n`);
      if (bytes) {
        append('stream\n');
        append(bytes);
        append('\nendstream\n');
      }
      append('endobj\n');
    };
    append('%PDF-1.4\n');
    append(new Uint8Array([37, 226, 227, 207, 211, 10]));
    // A single image XObject preserves the full composition in a portable PDF.
    object('<< /Type /Catalog /Pages 2 0 R >>');
    object('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /Board 4 0 R >> >> /Contents 5 0 R >>`);
    object(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.byteLength} >>`, jpeg);
    const content = encoder.encode(`q\n${pageWidth} 0 0 ${pageHeight} 0 0 cm\n/Board Do\nQ`);
    object(`<< /Length ${content.byteLength} >>`, content);
    const index = size;
    // Cross-reference offsets are counted in bytes, including the binary image.
    append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
    for (const offset of offsets.slice(1)) append(`${String(offset).padStart(10, '0')} 00000 n \n`);
    append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${index}\n%%EOF\n`);
    return new Blob(chunks, { type: 'application/pdf' });
  }

  async function createExport(board, format) {
    const { canvas, missing } = await render(board);
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(value => value ? resolve(value) : reject(new Error('Could not encode this board.')),
        format === 'pdf' ? 'image/jpeg' : 'image/png', .93);
    });
    if (format === 'pdf' && blob.type !== 'image/jpeg') throw new Error('This browser could not encode the PDF image.');
    return { blob: format === 'pdf' ? imageToPdf(new Uint8Array(await blob.arrayBuffer()), canvas.width, canvas.height) : blob, missing };
  }

  if (typeof module !== 'undefined') module.exports = { exportFrame, imageToPdf };
  else root.BoardExport = { create: createExport };
})(typeof window !== 'undefined' ? window : globalThis);
