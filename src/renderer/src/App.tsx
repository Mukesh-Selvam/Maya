import Settings from './components/Settings'
import Gateway from './components/Gateway'
import { useState } from 'react'
import Tools from './components/Tools'
import Timeline from './components/Timeline'
import Brain from './components/Brain'
import Memory from './components/Memory'
import CodeAgent from './components/CodeAgent'

function App(): React.JSX.Element {
  const [page, setPage] = useState<
    'brain' | 'memory' | 'gateway' | 'tools' | 'timeline' | 'settings' | 'code-agent'
  >('gateway')
  return (
    <>
      <nav className="app-navigation" aria-label="Main navigation">
        <span className="app-wordmark">MAYA</span>
        <button
          type="button"
          className={page === 'brain' ? 'active' : ''}
          aria-current={page === 'brain' ? 'page' : undefined}
          onClick={() => setPage('brain')}
        >
          Brain
        </button>
        <button
          type="button"
          className={page === 'memory' ? 'active' : ''}
          aria-current={page === 'memory' ? 'page' : undefined}
          onClick={() => setPage('memory')}
        >
          Memory
        </button>
        <button
          type="button"
          className={page === 'tools' ? 'active' : ''}
          aria-current={page === 'tools' ? 'page' : undefined}
          onClick={() => setPage('tools')}
        >
          Tools
        </button>
        <button
          type="button"
          className={page === 'code-agent' ? 'active' : ''}
          aria-current={page === 'code-agent' ? 'page' : undefined}
          onClick={() => setPage('code-agent')}
        >
          Code Agent
        </button>
        <button
          type="button"
          className={page === 'timeline' ? 'active' : ''}
          aria-current={page === 'timeline' ? 'page' : undefined}
          onClick={() => setPage('timeline')}
        >
          Timeline
        </button>
        <button
          type="button"
          className={page === 'gateway' ? 'active' : ''}
          aria-current={page === 'gateway' ? 'page' : undefined}
          onClick={() => setPage('gateway')}
        >
          Gateway
        </button>
        <button
          type="button"
          className={page === 'settings' ? 'active' : ''}
          aria-current={page === 'settings' ? 'page' : undefined}
          onClick={() => setPage('settings')}
        >
          Settings
        </button>
      </nav>
      <div hidden={page !== 'brain'}>
        <Brain />
      </div>
      <div hidden={page !== 'memory'}>
        <Memory />
      </div>
      <div hidden={page !== 'gateway'}>
        <Gateway />
      </div>
      <div hidden={page !== 'settings'}>
        <Settings />
      </div>
      <div hidden={page !== 'tools'}>
        <Tools />
      </div>
      <div hidden={page !== 'code-agent'}>
        <CodeAgent />
      </div>
      <div hidden={page !== 'timeline'}>
        <Timeline />
      </div>
    </>
  )
}

export default App
