import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function startServer() {
  const app = express();
  app.use(express.json());

  const apiKey = process.env.GEMINI_API_KEY;
  const ai = new GoogleGenAI({ apiKey: apiKey || '' });

  // API route for AI Style & Arrangement Generator
  app.post('/api/generate-style', async (req, res) => {
    try {
      const { prompt, tempo, timeSignature, genre } = req.body;
      
      if (!apiKey) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
      }

      const systemInstruction = `You are an expert Korg Pa series arranger keyboard style programmer and Balkan/Oriental music producer (similar to GA Studio). 
Generate a professional Korg Pa style configuration and chord progression pattern based on the user request.
Return valid JSON with the following structure:
{
  "styleName": "string",
  "tempo": number,
  "timeSignature": "string",
  "genre": "string",
  "description": "string",
  "intro": { "chords": ["C", "Am", "F", "G"], "description": "string" },
  "variation1": { "chords": ["C", "F", "G", "C"], "drumsPattern": "string", "bassPattern": "string", "accPattern": "string" },
  "variation2": { "chords": ["C", "Am", "Dm", "G"], "drumsPattern": "string", "bassPattern": "string", "accPattern": "string" },
  "fill": { "description": "string", "chords": ["C", "G7"] },
  "ending": { "chords": ["F", "G", "C"], "description": "string" },
  "recommendedScale": "Equal Temperament" | "Rast" | "Bayati" | "Hijaz" | "Saba" | "Kurd"
}
Ensure the response is strictly JSON.`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          { role: 'user', parts: [{ text: `Create a Korg Pa style for: ${prompt}. Genre: ${genre || 'Folk/Wedding'}, Tempo: ${tempo || 120}, Time Signature: ${timeSignature || '4/4'}` }] }
        ],
        config: {
          systemInstruction: systemInstruction,
          responseMimeType: 'application/json'
        }
      });

      const text = response.text;
      if (!text) {
        throw new Error('No response from Gemini API');
      }

      const styleData = JSON.parse(text);
      res.json(styleData);
    } catch (error: any) {
      console.error('Error generating style:', error);
      res.status(500).json({ error: error.message || 'Failed to generate style' });
    }
  });

  // Vite middleware for development
  const isProduction = process.env.NODE_ENV === 'production';
  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = process.env.PORT || 3000;
  app.listen(Number(port), '0.0.0.0', () => {
    console.log(`GA Studio Server running on http://0.0.0.0:${port}`);
  });
}

startServer();
