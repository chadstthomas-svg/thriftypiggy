// The drawing in the project image and at the end of the film: long messages go into the piggy bank as small ones.
const BODY = 'M172 104c7-10 19-15 29-14 3 0 4 3 3 6l-7 24c6 6 10 12 13 19h9c5 0 9 4 9 9v19c0 5-4 9-9 9h-12c-5 7-11 13-18 18v18c0 5-4 9-9 9h-17c-5 0-9-4-9-9v-8c-8 1-31 1-39 0v8c0 5-4 9-9 9H89c-5 0-9-4-9-9v-19c-17-11-28-28-28-46 0-32 31-54 70-54 19 0 36 4 50 11z';

const bubble = ({ x, y, w, lines, fill, ink, turn = 0, opacity = 1 }) => {
  const h = 26 + lines * 13, left = -w / 2, top = -h;
  const bars = Array.from({ length: lines }, (_, i) => `<rect x="${left + 14}" y="${top + 16 + i * 13}" width="${(w - 28) * (i === lines - 1 ? 0.55 : 1 - (i % 2) * 0.12)}" height="5" rx="2.5" fill="${ink}"/>`).join('');
  return `<g transform="translate(${x} ${y}) rotate(${turn})" opacity="${opacity}"><path d="M${left + 20} ${top + h - 2}v14l16-14z" fill="${fill}"/><rect x="${left}" y="${top}" width="${w}" height="${h}" rx="14" fill="${fill}"/>${bars}</g>`;
};

/** `time` runs from 0 to 1 while the messages fall; without it they hang in the air. */
export function art(time = null) {
  const messages = [
    { x: 126, y: -58, w: 150, lines: 6, fill: '#bfe0c4', ink: 'rgba(20,48,36,.32)', turn: -5 },
    { x: 116, y: 22, w: 92, lines: 3, fill: '#a9dcc6', ink: 'rgba(20,48,36,.34)', turn: 4 },
    { x: 122, y: 82, w: 48, lines: 1, fill: '#f4cf62', ink: 'rgba(90,58,4,.55)', turn: 0 }
  ];
  const fall = time === null ? 0 : (1 - time) ** 2 * 190;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="20 -170 220 390" style="overflow:visible" aria-hidden="true">
    <defs><linearGradient id="pig" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#d9ede1"/></linearGradient></defs>
    <ellipse cx="130" cy="211" rx="92" ry="8" fill="rgba(0,0,0,.22)"/>
    <path d="M56 143c-10 1-17-5-16-15" fill="none" stroke="#eaf6ee" stroke-width="8" stroke-linecap="round"/><path d="${BODY}" fill="url(#pig)"/>
    <rect x="94" y="107" width="56" height="9" rx="4.500" fill="#14382a"/><circle cx="184" cy="141" r="7.500" fill="#14382a"/>
    ${messages.map(message => bubble({ ...message, y: message.y - fall * (1 + messages.indexOf(message) * -0.2) })).join('')}
  </svg>`;
}
