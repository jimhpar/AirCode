import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';

export const AirCodePreferenceSchema: PreferenceSchema = {
    properties: {
        'configureModels.geminiApiKey': {
            type: 'string',
            default: '',
            description: 'Google AI Studio (Gemini) API Key.',
        },
        'configureModels.localModelsDir': {
            type: 'string',
            default: '',
            description: 'Local folder path containing offline .gguf model files (e.g. D:\\AI-Models).',
            markdownDescription:
                'Local folder path containing offline `.gguf` model files. [📁 Select Folder...](command:aircode.selectLocalModelsFolder)',
        },
        'configureModels.ollamaUrl': {
            type: 'string',
            default: 'http://localhost:11434',
            description: 'Ollama server base URL.',
        },
        'configureModels.lmStudioUrl': {
            type: 'string',
            default: 'http://localhost:1234',
            description: 'LM Studio or OpenAI-compatible local server URL.',
        },
    },
};
