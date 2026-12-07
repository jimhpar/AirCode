import { injectable } from '@theia/core/shared/inversify';
import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceLayout, PreferenceLayoutProvider } from '@theia/preferences/lib/browser/util/preference-layout';

export const AirCodePreferenceSchema: PreferenceSchema = {
    properties: {
        'aircodeGeneral.approvalMode': {
            type: 'string',
            enum: ['ask', 'auto'],
            enumDescriptions: [
                'Ask before editing files or running commands',
                'Automatically approve file edits and commands',
            ],
            default: 'ask',
            description: 'Approval mode for AirCode AI file edits and terminal commands.',
        },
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

@injectable()
export class AirCodePreferenceLayoutProvider extends PreferenceLayoutProvider {
    override getLayout(): PreferenceLayout[] {
        const base = super.getLayout();
        if (base.some(item => item.id === 'configureModels')) {
            return base;
        }
        return [
            {
                id: 'aircodeGeneral',
                label: 'AirCode General',
            },
            {
                id: 'configureModels',
                label: 'Configure Models',
            },
            ...base,
        ];
    }
}
