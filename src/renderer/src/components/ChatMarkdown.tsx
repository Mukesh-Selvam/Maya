import { createElement, Fragment } from 'react'
import type { ChatBlockNode, ChatInlineNode } from './chat-markdown'
import {
  makeChatTextVisible,
  parseChatInline,
  parseChatMarkdown,
  tokenizeChatCode
} from './chat-markdown'

interface ChatMarkdownProps {
  value: string
  onCopyCode: (code: string) => void
  onOpenLink: (url: string, linkText: string) => void
}

function renderInline(
  nodes: ChatInlineNode[],
  onOpenLink: (url: string, linkText: string) => void
): React.JSX.Element[] {
  return nodes.map((node, index) => {
    if (node.type === 'text') {
      return <Fragment key={index}>{makeChatTextVisible(node.value)}</Fragment>
    }
    if (node.type === 'code') {
      return (
        <code className="chat-inline-code" key={index}>
          {makeChatTextVisible(node.value)}
        </code>
      )
    }
    if (node.type === 'image') {
      return (
        <span className="chat-markdown-image-text" key={index}>
          [Image: {makeChatTextVisible(node.alt)}] {makeChatTextVisible(node.url)}
        </span>
      )
    }
    let supportedLink: boolean
    try {
      const url = new URL(node.url)
      supportedLink =
        (url.protocol === 'https:' || url.protocol === 'http:') &&
        url.hostname.length > 0 &&
        url.username.length === 0 &&
        url.password.length === 0 &&
        url.href.length <= 2048 &&
        !containsWhitespaceOrControl(node.url)
    } catch {
      supportedLink = false
    }
    if (!supportedLink) {
      return (
        <span className="chat-markdown-image-text" key={index}>
          {makeChatTextVisible(node.label)} [Blocked link: {makeChatTextVisible(node.url)}]
        </span>
      )
    }
    const labelDiffers = node.label !== node.url
    return (
      <span className="chat-markdown-link" key={index}>
        <button
          type="button"
          className="chat-markdown-link-button"
          onClick={() => onOpenLink(node.url, node.label)}
        >
          {makeChatTextVisible(node.label)}
        </button>
        {labelDiffers && (
          <>
            <span className="chat-link-mismatch-warning">Link text differs from destination</span>
            <span className="chat-link-destination">{makeChatTextVisible(node.url)}</span>
          </>
        )}
      </span>
    )
  })
}

function containsWhitespaceOrControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charCodeAt(index)
    if (character <= 32 || character === 127) return true
  }
  return false
}

function ChatCodeBlock({
  language,
  value,
  onCopyCode
}: {
  language: string
  value: string
  onCopyCode: (code: string) => void
}): React.JSX.Element {
  const tokens = tokenizeChatCode(value, language)
  return (
    <div className="chat-code-block">
      <div className="chat-code-block-heading">
        <span>{language === 'text' ? 'Code' : makeChatTextVisible(language)}</span>
        <button type="button" className="chat-code-copy-button" onClick={() => onCopyCode(value)}>
          Copy code
        </button>
      </div>
      <pre
        className="chat-code-scroll"
        tabIndex={0}
        aria-label={`${language === 'text' ? 'Code' : language} code block`}
      >
        <code>
          {tokens.map((token, index) => (
            <span className={`chat-code-token-${token.type}`} key={index}>
              {makeChatTextVisible(token.value)}
            </span>
          ))}
        </code>
      </pre>
    </div>
  )
}

function renderBlocks(
  blocks: ChatBlockNode[],
  onCopyCode: (code: string) => void,
  onOpenLink: (url: string, linkText: string) => void
): React.JSX.Element[] {
  return blocks.map((block, index) => {
    if (block.type === 'code') {
      return (
        <ChatCodeBlock
          key={index}
          language={block.language}
          value={block.value}
          onCopyCode={onCopyCode}
        />
      )
    }
    if (block.type === 'quote') {
      return (
        <blockquote className="chat-markdown-quote" key={index}>
          {renderBlocks(block.children, onCopyCode, onOpenLink)}
        </blockquote>
      )
    }
    if (block.type === 'list') {
      const List = block.ordered ? 'ol' : 'ul'
      return (
        <List className="chat-markdown-list" key={index}>
          {block.items.map((item, itemIndex) => (
            <li key={itemIndex}>{renderBlocks(item, onCopyCode, onOpenLink)}</li>
          ))}
        </List>
      )
    }

    const tag = block.type === 'heading' ? `h${block.level}` : 'p'
    return createElement(
      tag,
      { className: 'chat-markdown-paragraph', key: index },
      renderInline(parseChatInline(block.value), onOpenLink)
    )
  })
}

export default function ChatMarkdown({
  value,
  onCopyCode,
  onOpenLink
}: ChatMarkdownProps): React.JSX.Element {
  const result = parseChatMarkdown(value)
  if (result.fallback) {
    return <div className="chat-markdown-fallback">{makeChatTextVisible(value)}</div>
  }
  return <div className="chat-markdown">{renderBlocks(result.blocks, onCopyCode, onOpenLink)}</div>
}
