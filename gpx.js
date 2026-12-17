const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => (
  { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]
));
const iso = (ms) => new Date(ms).toISOString();
const ele = (v) => (v == null || Number.isNaN(v) ? '' : `<ele>${Number(v).toFixed(1)}</ele>`);

export function buildGPX(track, points, pins) {
  const name = esc(track.name || 'Trasa');
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Stopa" xmlns="http://www.topografix.com/GPX/1/1">',
    `<metadata><name>${name}</name><time>${iso(track.startedAt)}</time></metadata>`,
  ];
  for (const p of pins) {
    out.push(`<wpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">${ele(p.alt)}<time>${iso(p.t)}</time><name>${esc(p.name)}</name></wpt>`);
  }
  out.push(`<trk><name>${name}</name><trkseg>`);
  for (const p of points) {
    out.push(`<trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">${ele(p.alt)}<time>${iso(p.t)}</time></trkpt>`);
  }
  out.push('</trkseg></trk>', '</gpx>');
  return out.join('\n');
}

export function fileName(track) {
  const d = new Date(track.startedAt);
  const p = (n) => String(n).padStart(2, '0');
  return `trasa-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.gpx`;
}

function download(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Natívne zdieľanie na iPhone, so zálohou na klasické stiahnutie.
export async function shareGPX(name, xml) {
  const file = new File([xml], name, { type: 'application/gpx+xml' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return 'shared';
    } catch (err) {
      if (err && err.name === 'AbortError') return 'cancelled';
    }
  }
  download(file);
  return 'downloaded';
}
