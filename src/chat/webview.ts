const chatForm = document.querySelector<HTMLFormElement>('#chat-form');
const messageInput = document.querySelector<HTMLTextAreaElement>('#message-input');
const messageList = document.querySelector<HTMLOListElement>('#messages');
const modelSelect = document.querySelector<HTMLSelectElement>('#model-select');
const sendButton = document.querySelector<HTMLButtonElement>('#send-button');

if (chatForm && messageInput && messageList && modelSelect && sendButton) {
	const appendMessage = (role: 'user' | 'assistant', text: string) => {
		const item = document.createElement('li');
		item.className = `message message--${role}`;
		item.textContent = text;
		messageList.append(item);
		messageList.scrollTop = messageList.scrollHeight;
	};

	messageInput.addEventListener('input', () => {
		sendButton.disabled = messageInput.value.trim().length === 0;
	});

	chatForm.addEventListener('submit', (event) => {
		event.preventDefault();
		const message = messageInput.value.trim();
		if (!message) {
			return;
		}

		appendMessage('user', message);
		appendMessage('assistant', `No AI model is connected yet. Selected model: ${modelSelect.selectedOptions[0]?.textContent ?? 'none'}.`);
		messageInput.value = '';
		sendButton.disabled = true;
		messageInput.focus();
	});
}