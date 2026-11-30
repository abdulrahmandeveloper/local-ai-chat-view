declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
};

const vscode = acquireVsCodeApi();

const chatForm = document.querySelector<HTMLFormElement>("#chat-form");
const messageInput =
  document.querySelector<HTMLTextAreaElement>("#message-input");
const messageList = document.querySelector<HTMLOListElement>("#messages");
const modelSelect = document.querySelector<HTMLSelectElement>("#model-select");
const sendButton = document.querySelector<HTMLButtonElement>("#send-button");

if (chatForm && messageInput && messageList && modelSelect && sendButton) {
  window.addEventListener("message", (event) => {
    const data = event.data;

    if (data.type === "models") {
      modelSelect.replaceChildren();

      for (const model of data.models) {
        const option = document.createElement("option");

        option.value = model.name;
        option.textContent = model.name;

        modelSelect.appendChild(option);
      }

      if (modelSelect.options.length === 0) {
        modelSelect.add(new Option("No models installed", ""));
      }
    }

    if (data.type === "error") {
      modelSelect.replaceChildren(new Option("Ollama unavailable", ""));

      appendMessage("assistant", data.message);
    }
  });

  vscode.postMessage({
    type: "getModels",
  });

  const appendMessage = (role: "user" | "assistant", text: string) => {
    const item = document.createElement("li");
    item.className = `message message--${role}`;
    item.textContent = text;
    messageList.append(item);
    messageList.scrollTop = messageList.scrollHeight;
  };

  messageInput.addEventListener("input", () => {
    sendButton.disabled = messageInput.value.trim().length === 0;
  });

  chatForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const message = messageInput.value.trim();
    if (!message) {
      return;
    }

    appendMessage("user", message);
    appendMessage(
      "assistant",
      `No AI model is connected yet. Selected model: ${modelSelect.selectedOptions[0]?.textContent ?? "none"}.`,
    );
    messageInput.value = "";
    sendButton.disabled = true;
    messageInput.focus();
  });
}
