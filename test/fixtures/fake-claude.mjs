// Тестовий claude: режим береться з FAKE_CLAUDE_MODE, вміст відповіді з FAKE_CLAUDE_TEXT.
const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'crash') process.exit(2);
else {
  const text = mode === 'empty' ? '' : (process.env.FAKE_CLAUDE_TEXT ?? '');
  console.log(JSON.stringify({ type: 'result', is_error: false, result: text, num_turns: 1 }));
}
