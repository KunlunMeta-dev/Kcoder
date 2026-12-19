import { useMemo, useEffect, useRef, useState, useLayoutEffect } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { OfficeArtifactManifest,OfficeCanonicalSourceReadResult } from '../../../../shared/generated/contracts.js'
import { OfficeController } from './controller'
import { StableLabel } from '@/components/ui/stable-content'

export function CanonicalSourceDetails({controller,manifest}:{controller:OfficeController;manifest:OfficeArtifactManifest}) {
  const {t}=useTranslation('officeIntegration')
  const [metadata,setMetadata]=useState<OfficeCanonicalSourceReadResult|null>(null)
  const [error,setError]=useState(false);const [text,setText]=useState<string|null>(null);const [busy,setBusy]=useState(false)
  const scope=controller.scopeKey(), {id,revision}=manifest
  const resetOwner = useMemo(() => ({controller, scope, id, revision}), [controller, scope, id, revision])
  const pending=useRef<{owner:typeof resetOwner;abort:AbortController}|null>(null)
  const [previousOwner, setPreviousOwner] = useState(resetOwner)
  if (previousOwner !== resetOwner) { setPreviousOwner(resetOwner); setMetadata(null);setText(null);setError(false);setBusy(false) }
  useLayoutEffect(()=>{
    const reads=pending
    return()=>{
      const read=reads.current
      if(read?.owner===resetOwner){reads.current=null;read.abort.abort()}
    }
  },[resetOwner])
  useEffect(()=>{
    const abort=new AbortController();pending.current={owner:resetOwner,abort}
    void resetOwner.controller.canonicalSource({id:resetOwner.id,revision:resetOwner.revision},abort.signal).then(value=>{if(!abort.signal.aborted)setMetadata(value)}).catch(()=>{if(!abort.signal.aborted)setError(true)})
    return()=>abort.abort()
  },[resetOwner])
  const read=async()=>{
    const abort=new AbortController();pending.current?.abort.abort();pending.current={owner:resetOwner,abort};setBusy(true);setError(false)
    try{const value=await controller.canonicalSourceText({id,revision},abort.signal);if(!abort.signal.aborted)setText(value)}
    catch{if(!abort.signal.aborted)setError(true)}finally{if(pending.current?.abort===abort)setBusy(false)}
  }
  const download=()=>{
    if(text===null)return;const url=URL.createObjectURL(new Blob([text],{type:'application/json;charset=utf-8'}));const link=document.createElement('a');link.href=url;link.download=`generation_source_${manifest.id.replace(/[^A-Za-z0-9_.-]/g,'_').slice(0,80)}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),0)
  }
  return <section className="mt-3 space-y-2 text-sm text-text-secondary" aria-label={t('canonicalTitle')}>
    <p>{error?t('canonicalUnavailable'):metadata?.availability==='not_recorded'?t('canonicalMissing'):metadata?.source?t('canonicalSaved'):t('canonicalChecking')}</p>
    {metadata?.source&&<Button variant="ghost" size="sm" disabled={busy} onClick={()=>void read()}><StableLabel alternatives={[t('loading'), t('canonicalInspect')]}>{busy ? t('loading') : t('canonicalInspect')}</StableLabel></Button>}
    {busy&&<Button variant="ghost" size="sm" onClick={()=>{pending.current?.abort.abort();setBusy(false)}}>{t('cancel')}</Button>}
    {text!==null&&<details open className="studio-card-spacing rounded-lg border border-border"><summary className="cursor-pointer">{t('canonicalReadonly')}</summary><p className="my-2">{t('canonicalPreviewBounded')}</p><pre className="max-h-80 max-w-full overflow-auto whitespace-pre-wrap break-all rounded bg-surface p-3 font-mono text-xs text-text-primary">{text.slice(0,16_000)}</pre><Button variant="outline" size="sm" className="mt-2" onClick={download}>{t('canonicalDownload')}</Button></details>}
  </section>
}
