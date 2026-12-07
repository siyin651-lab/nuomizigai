import React, { useRef, useState } from 'react';
import type { CharacterFaceRef } from '../../types';
import { putImageBlob } from '../../utils/blobRef';
import TokenImg from '../os/TokenImg';

const MAX_FACE_REFS = 4;

/**
 * 角色的生图参考脸编辑面板。上传的图存 blob_assets（内容哈希去重），角色数据里
 * 只存 `blobref:` 令牌，随角色数据进备份。这些参考脸会在角色 [[SEND_IMAGE:]]
 * 发图时和锁脸铁则提示词一起交给独立生图 API。
 */
export default function FaceRefsPanel({ refs, onChange }: {
  refs?: CharacterFaceRef[];
  onChange: (next: CharacterFaceRef[] | undefined) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const list = refs ?? [];

  const handleFiles = async (files: FileList | null) => {
    setError('');
    if (!files || files.length === 0) return;
    const picked = Array.from(files).slice(0, MAX_FACE_REFS - list.length);
    if (picked.length === 0) {
      setError(`最多存 ${MAX_FACE_REFS} 张参考脸`);
      return;
    }
    setBusy(true);
    try {
      const added: CharacterFaceRef[] = [];
      for (const file of picked) {
        if (!file.type.startsWith('image/')) throw new Error('只能上传图片文件');
        if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} 超过 20 MB，请压缩后再上传`);
        const imageRef = await putImageBlob(file);
        added.push({
          id: `face-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          imageRef,
          fileName: file.name,
          mimeType: file.type,
          importedAt: Date.now(),
        });
      }
      onChange([...list, ...added]);
    } catch (e) {
      setError(e instanceof Error ? e.message : '上传失败，请重试');
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const removeAt = (id: string) => {
    const next = list.filter(ref => ref.id !== id);
    onChange(next.length ? next : undefined);
  };

  return (
    <div className="px-4 py-3 space-y-3">
      <div>
        <span className="block text-sm font-semibold text-slate-700">生图参考脸（锁脸）</span>
        <span className="mt-1 block text-xs leading-relaxed text-slate-400">
          上传这个角色的正面清晰照片，角色在私聊里发图片时会严格保持这张脸。
          多张不同角度的参考更稳（正面优先），最多 {MAX_FACE_REFS} 张；只传一次，换人才需要重传。
        </span>
      </div>
      {list.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {list.map(ref => (
            <div key={ref.id} className="relative group">
              <TokenImg
                value={ref.imageRef}
                alt="参考脸"
                className="w-16 h-16 object-cover rounded-xl border border-slate-200"
                loading="lazy"
                decoding="async"
              />
              <button
                type="button"
                aria-label="删除这张参考脸"
                onClick={() => removeAt(ref.id)}
                className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-slate-700 text-white text-[10px] leading-none flex items-center justify-center opacity-90"
              >×</button>
            </div>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2">
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={e => handleFiles(e.target.files)}
        />
        <button
          type="button"
          disabled={busy || list.length >= MAX_FACE_REFS}
          onClick={() => inputRef.current?.click()}
          className="px-3 py-1.5 rounded-xl bg-primary/5 text-primary text-xs font-bold disabled:opacity-50"
        >
          {busy ? '正在上传…' : list.length >= MAX_FACE_REFS ? '已存满' : '+ 上传参考脸'}
        </button>
        <span className="text-[10px] text-slate-400">{list.length}/{MAX_FACE_REFS} 张</span>
      </div>
      {error && <p className="text-[11px] text-rose-500">{error}</p>}
      <p className="text-[10px] text-slate-400 leading-relaxed">
        需要先在 设置 → API 配置 → 生图 接入独立生图 API，角色才会发图。
      </p>
    </div>
  );
}
