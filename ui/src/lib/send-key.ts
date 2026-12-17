// The key that sends the text of a box to the agent. Every text box whose
// text goes to the agent and that has a key for sending it uses this file.

// The `keyCode` of a key press that an input method uses. An input method is
// what people type Japanese, Chinese or Korean with.
const INPUT_METHOD_KEY_CODE = 229;

// Handles a key press in a text box whose text goes to the agent.
//   - Enter calls `send`.
//   - Shift with Enter is left to the browser, which starts a new line.
//   - Enter that accepts a word of an input method is left to the input
//     method. WebKit reports that key press with `isComposing` false, and
//     only its `keyCode` tells it apart from other presses of Enter.
//   - Enter that repeats because the key is held down does nothing. Without
//     this, holding Enter on a button that opens a dialog would also start
//     the job of that dialog, because its text box has the keyboard focus.
export function sendOnEnter(event: KeyboardEvent, send: () => void) {
  if (event.key !== 'Enter' || event.shiftKey) return;
  const acceptsWord =
    event.isComposing || event.keyCode === INPUT_METHOD_KEY_CODE;
  if (acceptsWord) return;
  event.preventDefault();
  if (!event.repeat) send();
}
