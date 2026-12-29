const { Groq } = require('groq-sdk');
const { GoogleGenAI } = require('@google/genai');
const OpenAI = require('openai');
const Email = require('../models/Email');
const Folder = require('../models/Folder');
const { google } = require('googleapis');
const User = require('../models/User');

// Initialize providers safely
const groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY });
const geminiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const openRouterClient = new OpenAI({
  baseURL: 'https://openrouter.ai/api/v1',
  apiKey: process.env.OPENROUTER_API_KEY,
});

async function getLiveFreeModels() {
  try {
    const response = await fetch('https://openrouter.ai/api/v1/models');
    const data = await response.json();
    const freeModels = data.data
      .filter(m => m.pricing && m.pricing.prompt === "0" && m.pricing.completion === "0")
      .map(m => m.id);
    return freeModels.length > 0 ? freeModels : ['meta-llama/llama-3.1-8b-instruct:free'];
  } catch (error) {
    return ['meta-llama/llama-3.1-8b-instruct:free'];
  }
}

// Helper: turns "NxtWave jobs" into a flexible MongoDB query
function buildEmailSearchQuery(rawQuery, userId) {
  const cleanQuery = rawQuery.replace(/["']/g, "").trim();
  const stopWords = new Set(['the', 'and', 'for', 'from', 'with', 'about', 'emails', 'email', 'mail']);
  
  const tokens = cleanQuery
    .split(/\s+/)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) // escape regex chars
    .map(w => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w)) // "jobs" -> "job"
    .filter(w => w.length > 1 && !stopWords.has(w.toLowerCase()));

  if (tokens.length === 0) {
    const fallbackRegex = new RegExp(cleanQuery, 'i');
    return {
      userId,
      $or: [{ subject: fallbackRegex }, { snippet: fallbackRegex }, { sender: fallbackRegex }, { body: fallbackRegex }]
    };
  }

  // Every meaningful word must appear somewhere in the email (subject, sender, snippet, or body)
  return {
    userId,
    $and: tokens.map(token => {
      const regex = new RegExp(token, 'i');
      return {
        $or: [{ subject: regex }, { snippet: regex }, { sender: regex }, { body: regex }]
      };
    })
  };
}

async function searchDatabase(query, userId) {
  console.log(`🔍 Orchestrator DB Search: "${query}"`);
  const mongoQuery = buildEmailSearchQuery(query, userId);

  const results = await Email.find(mongoQuery)
    .sort({ date: -1 }) // <-- Newest emails first!
    .limit(15);         // <-- Increased from 5

  if (results.length === 0) return "No matching emails found in database.";

  return results
    .map(e => `From: ${e.sender}\nDate: ${e.date}\nSubject: ${e.subject}\nSnippet: ${e.snippet}\nBody: ${(e.body || '').substring(0, 500)}...`)
    .join('\n\n---\n\n');
}

// 1. GROQ INFERENCE (Switched to highly stable legacy ID)
async function callGroq(messages) {
  const completion = await groqClient.chat.completions.create({
    model: 'openai/gpt-oss-20b', 
    messages: messages,
    temperature: 0.3,
  });
  return completion.choices[0].message.content;
}

// 2. GEMINI INFERENCE 
async function callGemini(systemPrompt, userPrompt) {
  const response = await geminiClient.models.generateContent({
    model: 'gemini-3.6-flash',
    contents: userPrompt,
    config: {
      systemInstruction: systemPrompt,
    },
  });
  // FIXED: No parentheses. It is a getter property in the new SDK.
  return response.text; 
}

// 3. OPENROUTER INFERENCE 
async function callOpenRouter(messages) {
  const freeModels = await getLiveFreeModels();
  const primaryModel = freeModels[0];
  const fallbackArray = freeModels.slice(1, 5);
  
  const completion = await openRouterClient.chat.completions.create({
    model: primaryModel,
    extra_body: {
      models: fallbackArray
    },
    messages: messages,
  });
  return completion.choices[0].message.content;
}

// UNIFIED INTELLIGENT ROUTING & FAILOVER LAYER 
async function processAIRequest(taskInstruction, userId, history = []) {
  const currentDate = new Date().toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  });

  // 1. Load the latest 40 emails so the AI can actually SEE your inbox
  const recentEmails = await Email.find({ userId })
    .sort({ date: -1 })
    .limit(40)
    .select('_id sender subject snippet date');

  const inboxContext = recentEmails.length === 0
    ? 'Inbox is empty.'
    : recentEmails.map((e, i) =>
        `[${i}] Date: ${e.date ? new Date(e.date).toDateString() : 'Unknown'} | From: ${e.sender} | Subject: ${e.subject} | Snippet: ${(e.snippet || '').substring(0, 120)}`
      ).join('\n');

  const systemPrompt = `You are Mailer, a smart email assistant. Today is ${currentDate}.
Below is the user's recent inbox (each email has an index like [0], [1], etc.):

${inboxContext}

INSTRUCTIONS:
- Understand the user's intent semantically (e.g., "urgent job offer application" matches job alerts, interview invites, or application updates even if those exact words aren't used).
NEVER claim you created a calendar event or reminder in a "reply" action. To create one, you MUST use the "create_event" action.
- You MUST respond ONLY with a valid JSON object (no markdown fences, no extra text) in one of these three formats:

1. If the user wants to move, sort, group, or categorize emails into a folder:
{"action": "categorize", "folderName": "Folder Name", "emailIndices": [0, 3, 5], "reply": "Short confirmation message"}

2. If the user wants to create a calendar event or set a reminder on Google Calendar:
{"action": "create_event", "summary": "Event Title", "description": "Short details", "startTime": "2026-12-30T10:00:00+05:30", "endTime": "2026-12-30T11:00:00+05:30", "reminderMinutes": 30, "reply": "Short confirmation message"}

3. For any other request (chat, searching, summarizing, listing emails):
{"action": "reply", "reply": "Your helpful response here"}`;

  const safeHistory = Array.isArray(history) ? history.slice(-6) : [];
  const messages = [
    { role: 'system', content: systemPrompt },
    ...safeHistory,
    { role: 'user', content: taskInstruction }
  ];

  // 2. Call AI with failover
  let rawResponse = '';
  try {
    rawResponse = await callGroq(messages);
  } catch (groqError) {
    console.error('❌ Groq Error:', groqError.message || groqError);
    try {
      rawResponse = await callGemini(systemPrompt, taskInstruction);
    } catch (geminiError) {
      console.error('❌ Gemini Error:', geminiError.message || geminiError);
      rawResponse = await callOpenRouter(messages);
    }
  }

  // 3. Parse JSON safely (handles cases where the model wraps JSON in ```json ... ```)
  let parsed;
  try {
    const cleaned = rawResponse.replace(/```json|```/gi, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
  } catch {
    // Fallback if model replied in plain text
    return rawResponse;
  }

  // 4. Execute folder creation + move if requested
  if (parsed.action === 'categorize' && parsed.folderName) {
    const folderName = parsed.folderName.trim();
    const validEmails = (parsed.emailIndices || [])
      .map(idx => recentEmails[idx])
      .filter(Boolean);

    let folder = await Folder.findOne({ userId, name: new RegExp('^' + folderName + '$', 'i') });
    if (!folder) {
      folder = new Folder({ userId, name: folderName, color: '#3B82F6' });
      await folder.save();
    }

    if (validEmails.length === 0) {
      return `I created/found the "${folder.name}" folder, but didn't see any matching emails in your recent 40 emails.`;
    }

    await Email.updateMany(
      { _id: { $in: validEmails.map(e => e._id) } },
      { $addToSet: { folders: folder._id } }
    );

    return parsed.reply || `✅ Moved ${validEmails.length} email(s) into "${folder.name}".`;
  }
  if (parsed.action === 'create_event' && parsed.summary && parsed.startTime) {
    const user = await User.findById(userId);
    if (!user || !user.tokens) {
      return 'Could not access your Google Calendar. Please sign in with Google again.';
    }

    try {
      const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET
      );
      oauth2Client.setCredentials(user.tokens);

      const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

      const startDate = new Date(parsed.startTime);
      const endDate = parsed.endTime
        ? new Date(parsed.endTime)
        : new Date(startDate.getTime() + 60 * 60 * 1000);

      const eventRes = await calendar.events.insert({
        calendarId: 'primary',
        requestBody: {
          summary: parsed.summary,
          description: parsed.description || '',
          start: { dateTime: startDate.toISOString(), timeZone: 'Asia/Kolkata' },
          end: { dateTime: endDate.toISOString(), timeZone: 'Asia/Kolkata' },
          reminders: {
            useDefault: false,
            overrides: [{ method: 'popup', minutes: parsed.reminderMinutes || 30 }]
          }
        }
      });

      return `${parsed.reply || `Added "${parsed.summary}" to your Google Calendar.`}\n\n[Open Event in Google Calendar](${eventRes.data.htmlLink})`;
    } catch (calError) {
      console.error('Calendar Insert Error:', calError.message || calError);
      return `Failed to add event to Google Calendar: ${calError.message}`;
    }
  }

  return parsed.reply || rawResponse;
}
// --- NEW: DEDICATED WRITING ASSISTANT ---
async function processDraftAssist(draft, action) {
  const systemPrompt = `You are an expert email copywriter. Rewrite the user's draft based on the requested action.
CRITICAL RULES:
- Output ONLY the revised email text.
- Do not include conversational filler like "Here is the rewritten email:" or quotes.
- Keep the formatting clean.`;

  const userPrompt = `Action requested: ${action}\n\nOriginal Draft:\n${draft}`;

  try {
    // We strictly use Groq here because we need instant, sub-second UI feedback
    const completion = await groqClient.chat.completions.create({
      model: 'openai/gpt-oss-20b', 
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.5, // Slightly higher for creativity in writing
    });
    return completion.choices[0].message.content.trim();
  } catch (error) {
    console.error('❌ Draft Assist Error:', error.message || error);
    throw new Error('Failed to rewrite draft');
  }
}

module.exports = { processAIRequest, processDraftAssist };