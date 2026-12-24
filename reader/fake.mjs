// A stand-in that "reads" the text a made-up file consists of. reader/check.mjs tests the real one.
export const fakeReader = () => {
  const asked = [];
  return { available: true, asked, async read({ data, name }) {
    asked.push(name);
    const text = Buffer.from(data, 'base64').toString();
    if (text.startsWith('BROKEN')) throw new Error('This file could not be read.');
    return { kind: name.endsWith('.pdf') ? 'pdf' : 'picture', unit: 'page', total: 1, pages: [{ number: 1, text, scanned: !name.endsWith('.pdf') }] };
  } };
};
export const base64 = text => Buffer.from(text).toString('base64');
export const picture = text => `data:image/png;base64,${base64(text)}`;

