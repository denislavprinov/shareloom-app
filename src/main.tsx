import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { forwardConsole } from './lib/consoleLog'
import './styles/index.css'
import { evenThreads } from './styles/threads'

forwardConsole()
evenThreads()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
