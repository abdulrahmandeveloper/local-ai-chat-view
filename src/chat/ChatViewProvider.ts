import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';

export class ChatViewProvider implements vscode.WebviewViewProvider {
	static readonly viewType = 'local-ai-chat-view.chatView';

	constructor(private readonly extensionUri: vscode.Uri) {}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		const mediaUri = vscode.Uri.joinPath(this.extensionUri, 'media');
		const distUri = vscode.Uri.joinPath(this.extensionUri, 'dist');

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [mediaUri, distUri],
		};
		webviewView.webview.html = this.getHtml(webviewView.webview);
	}

	private getHtml(webview: vscode.Webview): string {
		const html = readFileSync(join(this.extensionUri.fsPath, 'media', 'chat.html'), 'utf8');
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'chat.css'));
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'chat.js'));
		const nonce = randomBytes(16).toString('base64');

		return html
			.replaceAll('{{cspSource}}', webview.cspSource)
			.replaceAll('{{nonce}}', nonce)
			.replace('{{styleUri}}', styleUri.toString())
			.replace('{{scriptUri}}', scriptUri.toString());
	}
}