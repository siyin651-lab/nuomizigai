import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatParser } from './chatParser';
import {
  buildFaceLockPrompt,
  DEFAULT_FACE_LOCK_STRENGTH,
  DEFAULT_IMAGE_GEN_CHANCE,
  generateImageWithFaceLock,
  isImageGenApiReady,
  isImageGenPromptReady,
  readFaceLockStrengthFromStorage,
  readImageGenChanceFromStorage,
  resolveImageGenEndpoint,
  shouldOfferImageGenThisTurn,
  writeFaceLockStrengthToStorage,
  writeImageGenChanceToStorage,
} from './imageGenApi';
import type { ImageGenApiConfig } from '../types';

const config: ImageGenApiConfig = {
  enabled: true,
  baseUrl: 'https://image.example.com/v1',
  apiKey: 'image-key',
  model: 'image-model',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('independent image gen API', () => {
  it('treats an enabled slot with url and model as ready, and rejects missing pieces', () => {
    expect(isImageGenApiReady(config)).toBe(true);
    expect(isImageGenApiReady({ ...config, enabled: false })).toBe(false);
    expect(isImageGenApiReady({ ...config, baseUrl: '' })).toBe(false);
    expect(isImageGenApiReady({ ...config, model: '' })).toBe(false);
    expect(resolveImageGenEndpoint({ ...config, apiKey: '' })).toBeNull();
    expect(resolveImageGenEndpoint({ ...config, apiKey: '', baseUrl: 'http://127.0.0.1:9000/v1' })).toBeTruthy();
  });

  it('requires uploaded face refs before teaching [[SEND_IMAGE]] in prompts', () => {
    expect(isImageGenPromptReady({ faceRefs: [{ id: 'a', imageRef: 'blobref:b_1' }] }, config)).toBe(true);
    expect(isImageGenPromptReady({ faceRefs: [] }, config)).toBe(false);
    expect(isImageGenPromptReady(undefined, config)).toBe(false);
    expect(isImageGenPromptReady({ faceRefs: [{ id: 'a', imageRef: 'blobref:b_1' }] }, { ...config, enabled: false })).toBe(false);
  });

  it('builds a face-lock prompt that locks the identity but frees the pose (default balanced tier)', () => {
    const prompt = buildFaceLockPrompt('在阳台浇花', 2);
    expect(prompt).toContain('共 2 张');
    expect(prompt).toContain('不得重绘');
    // 默认档（balanced）：姿势构图自由，不再强制贴合参考图的头部角度。
    expect(prompt).toContain('不要照搬参考图里的姿势和机位');
    expect(prompt).not.toContain('头部旋转与倾斜角度');
    expect(prompt).toContain('场景描述：在阳台浇花');
    const withoutRefs = buildFaceLockPrompt('在阳台浇花', 0);
    expect(withoutRefs).toContain('本次没有参考图');
    expect(withoutRefs).not.toContain('多张参考图冲突时');
  });

  it('scales pose freedom with the global lock strength (strict / free tiers)', () => {
    const strict = buildFaceLockPrompt('在阳台浇花', 1, 90);
    expect(strict).toContain('头部旋转与倾斜角度');
    expect(strict).toContain('贴近参考图');
    const free = buildFaceLockPrompt('在阳台浇花', 1, 10);
    expect(free).toContain('忽略参考图的姿势与机位');
    // 无参考图时任何档位都只走"直接按描述生成"。
    expect(buildFaceLockPrompt('风景', 0, 90)).not.toContain('不得重绘');
  });

  it('persists and clamps the global face lock strength', () => {
    localStorage.removeItem('os_image_gen_face_lock_strength');
    expect(readFaceLockStrengthFromStorage()).toBe(DEFAULT_FACE_LOCK_STRENGTH);
    writeFaceLockStrengthToStorage(75);
    expect(readFaceLockStrengthFromStorage()).toBe(75);
    writeFaceLockStrengthToStorage(500);
    expect(readFaceLockStrengthFromStorage()).toBe(100);
    writeFaceLockStrengthToStorage(-3);
    expect(readFaceLockStrengthFromStorage()).toBe(0);
    localStorage.removeItem('os_image_gen_face_lock_strength');
  });

  it('rolls the per-turn image gen teaching against the global chance', () => {
    localStorage.removeItem('os_image_gen_chance');
    expect(readImageGenChanceFromStorage()).toBe(DEFAULT_IMAGE_GEN_CHANCE);
    expect(shouldOfferImageGenThisTurn()).toBe(true); // 默认 100：每轮都教

    writeImageGenChanceToStorage(0);
    expect(readImageGenChanceFromStorage()).toBe(0);
    expect(shouldOfferImageGenThisTurn()).toBe(false); // 0：从不

    writeImageGenChanceToStorage(50);
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.49); // 49 < 50 → 教
    try {
      expect(shouldOfferImageGenThisTurn()).toBe(true);
      randomSpy.mockReturnValue(0.51); // 51 ≥ 50 → 不教
      expect(shouldOfferImageGenThisTurn()).toBe(false);
      randomSpy.mockReturnValue(0.999);
      expect(shouldOfferImageGenThisTurn(100)).toBe(true); // 100 档不看骰子
      expect(shouldOfferImageGenThisTurn(0)).toBe(false);
    } finally {
      randomSpy.mockRestore();
    }
    writeImageGenChanceToStorage(150);
    expect(readImageGenChanceFromStorage()).toBe(100);
    localStorage.removeItem('os_image_gen_chance');
  });

  it('sends images/edits multipart with face refs and parses b64_json', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'QUFB' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const face = 'data:image/png;base64,QUFB';
    const result = await generateImageWithFaceLock({
      scene: '在阳台浇花',
      faceRefDataUrls: [face],
      config,
    });

    expect(result).toBe('data:image/png;base64,QUFB');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://image.example.com/v1/images/edits');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.get('model')).toBe('image-model');
    expect(form.get('prompt')).toContain('不得重绘');
    expect((form.get('image') as File).name).toBe('face.png');
  });

  it('falls back to images/generations without refs and requests b64 responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'QkJC' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateImageWithFaceLock({ scene: '一张风景', config });
    expect(result).toBe('data:image/png;base64,QkJC');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://image.example.com/v1/images/generations');
    const body = JSON.parse(init.body);
    expect(body.response_format).toBe('b64_json');
    expect(body.prompt).toContain('本次没有参考图');
  });

  it('parses chat-mode responses (message.images and inline data URIs) for conversational endpoints', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{
        message: {
          content: '好的！',
          images: [{ image_url: { url: 'data:image/png;base64,Q0ND' } }],
        },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateImageWithFaceLock({
      scene: '在阳台浇花',
      faceRefDataUrls: ['data:image/png;base64,QUFB'],
      config: { ...config, apiMode: 'chat' },
    });
    expect(result).toBe('data:image/png;base64,Q0ND');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://image.example.com/v1/chat/completions');
    const body = JSON.parse(init.body);
    const content = body.messages[0].content;
    expect(content[0].type).toBe('text');
    expect(content[0].text).toContain('不得重绘');
    expect(content[1]).toMatchObject({ type: 'image_url' });
  });

  it('extracts a data URI from markdown-ish chat content when the images field is missing', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: '![图](data:image/png;base64,Q0ND)' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateImageWithFaceLock({
      scene: '测试',
      faceRefDataUrls: ['data:image/png;base64,QUFB'],
      config: { ...config, apiMode: 'chat' },
    });
    expect(result).toBe('data:image/png;base64,Q0ND');
  });

  it('throws a user-facing error when the endpoint returns no image', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ url: 'not-a-url' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateImageWithFaceLock({ scene: '测试', config }))
      .rejects.toThrow('生图 API 没有返回图片');
  });
});

describe('splitResponse with image directives', () => {
  it('splits [[SEND_IMAGE:]] into its own part and keeps text around it', () => {
    const parts = ChatParser.splitResponse('今天天气不错！\n[[SEND_IMAGE: 在阳台浇花，午后阳光]]\n你也来嘛');
    expect(parts.map(p => p.type)).toEqual(['text', 'image', 'text']);
    expect(parts[1].content).toBe('在阳台浇花，午后阳光');
  });

  it('still parses emoji parts and tolerates full-width colons', () => {
    expect(ChatParser.splitResponse('[[SEND_EMOJI: 开心]]').map(p => p.type)).toEqual(['emoji']);
    expect(ChatParser.splitResponse('[[SEND_IMAGE： 阳台自拍]]').map(p => p.type)).toEqual(['image']);
  });
});
