import { createContext } from 'react'
import { EMPTY_KNOWLEDGE_CITATIONS, type KnowledgeServerCitationIndex } from '../../../../shared/knowledgeServerCitationIndex'

export * from '../../../../shared/knowledgeServerCitationIndex'

export const KnowledgeServerCitationsContext = createContext<KnowledgeServerCitationIndex>(EMPTY_KNOWLEDGE_CITATIONS)
