import { createContext, useContext, useState } from 'react'
import type { CoordinationMode, Proposal } from './coordination'

function useSession() {
  const [mode, setMode] = useState<CoordinationMode>('suggest')
  const [records, setRecords] = useState<Proposal[]>([])
  const record = (value: Proposal) => setRecords(rows => [...rows, value])
  const undo = (value: Proposal) =>
    setRecords(rows => rows.map(row => (row === value ? { ...row, choice: 'undone' } : row)))
  return { mode, setMode, records, record, undo }
}

export const CoordinationContext = createContext<ReturnType<typeof useSession> | undefined>(
  undefined
)

export function useCoordination() {
  const session = useSession()
  return useContext(CoordinationContext) ?? session
}
