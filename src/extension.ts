// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { ChatViewProvider } from './chat/host/ChatViewProvider';

let chatViewProvider: ChatViewProvider | undefined;

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export async function activate(context: vscode.ExtensionContext) {
	chatViewProvider = new ChatViewProvider(context.extensionUri, context.globalStorageUri);
	await chatViewProvider.initialize();
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(
			ChatViewProvider.viewType,
			chatViewProvider,
			{ webviewOptions: { retainContextWhenHidden: true } },
		),
	);
	context.subscriptions.push({ dispose: () => chatViewProvider?.dispose() });
	const attachmentCommands = [
		["local-ai-chat-view.attachFiles", "attachFiles"],
		["local-ai-chat-view.attachImages", "attachImages"],
		["local-ai-chat-view.attachFolder", "attachFolder"],
		["local-ai-chat-view.attachActiveEditor", "attachActiveEditor"],
		["local-ai-chat-view.attachSelection", "attachSelection"],
		["local-ai-chat-view.attachClipboardText", "attachClipboardText"],
	] as const;
	for (const [command, action] of attachmentCommands) {
		context.subscriptions.push(
			vscode.commands.registerCommand(command, async () => {
				await chatViewProvider?.executeAttachmentCommand(action);
			}),
		);
	}

	// Use the console to output diagnostic information (console.log) and errors (console.error)
	// This line of code will only be executed once when your extension is activated
	console.log('Congratulations, your extension "local-ai-chat-view" is now active!');

	// The command has been defined in the package.json file
	// Now provide the implementation of the command with registerCommand
	// The commandId parameter must match the command field in package.json
	const disposable = vscode.commands.registerCommand('local-ai-chat-view.helloWorld', () => {
		// The code you place here will be executed every time your command is executed
		// Display a message box to the user
		vscode.window.showInformationMessage('Hello World from Local AI Chat View!');
	});

	context.subscriptions.push(disposable);
}

// This method is called when your extension is deactivated
export async function deactivate() {
	await chatViewProvider?.deactivate();
	chatViewProvider = undefined;
}
