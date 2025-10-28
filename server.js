import express from 'express';
import cors from 'cors';
import * as fs from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import Anthropic from '@anthropic-ai/sdk';
import { betaMemoryTool } from '@anthropic-ai/sdk/helpers/beta/memory';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Initialize Anthropic client
const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// Memory Tool Implementation
class LocalFilesystemMemoryTool {
  constructor(basePath = './memory') {
    this.basePath = basePath;
    this.memoryRoot = path.join(this.basePath, 'memories');
  }

  static async init(basePath = './memory') {
    const memory = new LocalFilesystemMemoryTool(basePath);

    if (!(await exists(memory.memoryRoot))) {
      await fs.mkdir(memory.memoryRoot, { recursive: true });
    }

    return memory;
  }

  validatePath(memoryPath) {
    if (!memoryPath.startsWith('/memories')) {
      throw new Error(`Path must start with /memories, got: ${memoryPath}`);
    }

    const relativePath = memoryPath.slice('/memories'.length).replace(/^\//, '');
    const fullPath = relativePath ? path.join(this.memoryRoot, relativePath) : this.memoryRoot;

    const resolvedPath = path.resolve(fullPath);
    const resolvedRoot = path.resolve(this.memoryRoot);
    if (!resolvedPath.startsWith(resolvedRoot)) {
      throw new Error(`Path ${memoryPath} would escape /memories directory`);
    }

    return resolvedPath;
  }

  async view(command) {
    const fullPath = this.validatePath(command.path);

    if (!(await exists(fullPath))) {
      throw new Error(`Path not found: ${command.path}`);
    }

    const stat = await fs.stat(fullPath);

    if (stat.isDirectory()) {
      const items = [];
      const dirContents = await fs.readdir(fullPath);

      for (const item of dirContents.sort()) {
        if (item.startsWith('.')) {
          continue;
        }
        const itemPath = path.join(fullPath, item);
        const itemStat = await fs.stat(itemPath);
        items.push(itemStat.isDirectory() ? `${item}/` : item);
      }

      return `Directory: ${command.path}\n` + items.map((item) => `- ${item}`).join('\n');
    } else if (stat.isFile()) {
      const content = await fs.readFile(fullPath, 'utf-8');
      const lines = content.split('\n');

      let displayLines = lines;
      let startNum = 1;

      if (command.view_range && command.view_range.length === 2) {
        const startLine = Math.max(1, command.view_range[0]) - 1;
        const endLine = command.view_range[1] === -1 ? lines.length : command.view_range[1];
        displayLines = lines.slice(startLine, endLine);
        startNum = startLine + 1;
      }

      const numberedLines = displayLines.map(
        (line, i) => `${String(i + startNum).padStart(4, ' ')}: ${line}`,
      );

      return numberedLines.join('\n');
    } else {
      throw new Error(`Path not found: ${command.path}`);
    }
  }

  async create(command) {
    const fullPath = this.validatePath(command.path);
    const dir = path.dirname(fullPath);

    if (!(await exists(dir))) {
      await fs.mkdir(dir, { recursive: true });
    }

    await fs.writeFile(fullPath, command.file_text, 'utf-8');
    return `File created successfully at ${command.path}`;
  }

  async str_replace(command) {
    const fullPath = this.validatePath(command.path);

    if (!(await exists(fullPath))) {
      throw new Error(`File not found: ${command.path}`);
    }

    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${command.path}`);
    }

    const content = await fs.readFile(fullPath, 'utf-8');
    const count = content.split(command.old_str).length - 1;

    if (count === 0) {
      throw new Error(`Text not found in ${command.path}`);
    } else if (count > 1) {
      throw new Error(`Text appears ${count} times in ${command.path}. Must be unique.`);
    }

    const newContent = content.replace(command.old_str, command.new_str);
    await fs.writeFile(fullPath, newContent, 'utf-8');
    return `File ${command.path} has been edited`;
  }

  async insert(command) {
    const fullPath = this.validatePath(command.path);

    if (!(await exists(fullPath))) {
      throw new Error(`File not found: ${command.path}`);
    }

    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${command.path}`);
    }

    const content = await fs.readFile(fullPath, 'utf-8');
    const lines = content.split('\n');

    if (command.insert_line < 0 || command.insert_line > lines.length) {
      throw new Error(`Invalid insert_line ${command.insert_line}. Must be 0-${lines.length}`);
    }

    lines.splice(command.insert_line, 0, command.insert_text.replace(/\n$/, ''));
    await fs.writeFile(fullPath, lines.join('\n'), 'utf-8');
    return `Text inserted at line ${command.insert_line} in ${command.path}`;
  }

  async delete(command) {
    const fullPath = this.validatePath(command.path);

    if (command.path === '/memories') {
      throw new Error('Cannot delete the /memories directory itself');
    }

    if (!(await exists(fullPath))) {
      throw new Error(`Path not found: ${command.path}`);
    }

    const stat = await fs.stat(fullPath);

    if (stat.isFile()) {
      await fs.unlink(fullPath);
      return `File deleted: ${command.path}`;
    } else if (stat.isDirectory()) {
      await fs.rmdir(fullPath, { recursive: true });
      return `Directory deleted: ${command.path}`;
    } else {
      throw new Error(`Path not found: ${command.path}`);
    }
  }

  async rename(command) {
    const oldFullPath = this.validatePath(command.old_path);
    const newFullPath = this.validatePath(command.new_path);

    if (!(await exists(oldFullPath))) {
      throw new Error(`Source path not found: ${command.old_path}`);
    }

    if (await exists(newFullPath)) {
      throw new Error(`Destination already exists: ${command.new_path}`);
    }

    const newDir = path.dirname(newFullPath);
    if (!(await exists(newDir))) {
      await fs.mkdir(newDir, { recursive: true });
    }

    await fs.rename(oldFullPath, newFullPath);
    return `Renamed ${command.old_path} to ${command.new_path}`;
  }
}

async function exists(path) {
  return await fs
    .access(path)
    .then(() => true)
    .catch(() => false);
}

// Initialize memory tool
let memoryTool;
let memoryHandlers;

async function initMemory() {
  memoryHandlers = await LocalFilesystemMemoryTool.init('./memory');
  memoryTool = betaMemoryTool(memoryHandlers);
}

// Store conversation history
const conversations = new Map();

// Context management configuration
const CONTEXT_MANAGEMENT = {
  edits: [
    {
      type: 'clear_tool_uses_20250919',
      trigger: { type: 'input_tokens', value: 30000 },
      keep: { type: 'tool_uses', value: 3 },
      clear_at_least: { type: 'input_tokens', value: 5000 },
      exclude_tools: ['web_search'],
    },
  ],
};

// Chat endpoint
app.post('/api/chat', async (req, res) => {
  const { message, conversationId } = req.body;

  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  // Get or create conversation history
  let messages = conversations.get(conversationId) || [];
  
  // Add user message to history
  messages.push({ role: 'user', content: message });

  try {
    // Create a messages runner with memory tool
    const runner = client.beta.messages.toolRunner({
      messages: messages,
      tools: [memoryTool],
      model: process.env.MODEL || 'claude-sonnet-4-20250514',
      context_management: CONTEXT_MANAGEMENT,
      betas: ['context-management-2025-06-27'],
      max_tokens: 1024,
      max_iterations: 10,
    });

    // Run until completion
    const response = await runner.runUntilDone();

    // Add assistant message to history
    messages.push({ role: 'assistant', content: response.content });
    
    // Store updated conversation
    conversations.set(conversationId, messages);

    res.json({ 
      response: response.content,
      conversationId: conversationId 
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ 
      error: 'Failed to process message',
      details: error.message 
    });
  }
});

// Get memory status endpoint
app.get('/api/memory/status', async (req, res) => {
  try {
    const result = await memoryHandlers.view({ path: '/memories' });
    res.json({ status: 'active', content: result });
  } catch (error) {
    res.json({ status: 'error', message: error.message });
  }
});

// Clear conversation endpoint
app.post('/api/conversation/clear', (req, res) => {
  const { conversationId } = req.body;
  conversations.delete(conversationId);
  res.json({ success: true });
});

// Initialize and start server
async function startServer() {
  await initMemory();
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log('Memory system initialized at ./memory/memories');
  });
}

startServer().catch(console.error);
