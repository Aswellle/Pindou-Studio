/**
 * ContentManager — 后台「内容运营」模块:主题 / 合集 CRUD、关联模板排序、健康检查。
 *
 * 安全:所有写入直接打 Supabase,由 migration 0022 的 RLS(is_admin())强制;
 * 这里不提供任何「前端判断管理员就放开」的旁路。
 *
 * 关联编辑是「整组替换」:选中模板 → 上下移动 → 保存时一次性 setLinks,
 * 避免逐条增删产生中间态。
 */

import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react'
import { useGalleryContent } from '../hooks/useGalleryContent'
import { useScrollLock } from '../hooks/useScrollLock'
import { useDialogA11y } from '../hooks/useDialogA11y'
import {
  CONTENT_STATUS,
  TRANSLATION_LANGS,
  HOME_SECTION_KINDS,
  HOME_SECTION_SOURCE_KINDS,
  DEFAULT_SECTION_LIMIT,
  checkContentHealth,
  localizedContentText,
} from '../services/gallery/contentModel'
import './ContentManager.css'

const LANGS = [
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
]

function ContentModal({ title, onClose, dismissible = true, role = 'dialog', children }) {
  // 与后台其他模态框一致:打开期间锁背景滚动(引用计数)
  useScrollLock(true)
  // 遮罩永远不承担关闭职责,避免误触中断正在编辑的内容;
  // 破坏性确认额外传 dismissible=false:关闭按钮与 Escape 也不生效,
  // 必须点「取消」或「删除」才能离开。
  const { ref, dialogProps } = useDialogA11y({
    open: true,
    onClose,
    label: title,
    role,
    dismissible,
  })
  return createPortal(
    <div className="admin-modal-overlay">
      <div className="admin-modal wide" ref={ref} {...dialogProps} onClick={e => e.stopPropagation()}>
        <div className="admin-modal-header">
          <h3>{title}</h3>
          {dismissible && (
            <button className="admin-modal-close" onClick={onClose} aria-label="close">
              <X size={16} />
            </button>
          )}
        </div>
        <div className="admin-modal-body">{children}</div>
      </div>
    </div>,
    document.body
  )
}

const emptyForm = kind => ({
  slug: '',
  title: '',
  description: '',
  ...(kind === 'collection' ? { curationNote: '' } : {}),
  coverUrl: '',
  status: CONTENT_STATUS.DRAFT,
  isFeatured: false,
  sortOrder: 0,
  translations: Object.fromEntries(
    TRANSLATION_LANGS.map(lang => [
      lang,
      {
        title: '',
        description: '',
        ...(kind === 'collection' ? { curationNote: '' } : {}),
      },
    ])
  ),
})

/** UI 表单 → normalizeContentInput 的输入(空翻译字段转成 null 由模型处理) */
function formToInput(form) {
  return {
    ...form,
    sortOrder: form.sortOrder === '' ? 0 : Number(form.sortOrder),
  }
}

/** 已保存对象 → 表单 */
function contentToForm(content) {
  if (!content) return null
  return {
    slug: content.slug || '',
    title: content.title || '',
    description: content.description || '',
    ...('curationNote' in content ? { curationNote: content.curationNote || '' } : {}),
    coverUrl: content.coverUrl || '',
    status: content.status || CONTENT_STATUS.DRAFT,
    isFeatured: !!content.isFeatured,
    sortOrder: content.sortOrder ?? 0,
    translations: Object.fromEntries(
      TRANSLATION_LANGS.map(lang => {
        const tr = content.translations?.[lang] || {}
        return [
          lang,
          {
            title: tr.title || '',
            description: tr.description || '',
            ...('curationNote' in content ? { curationNote: tr.curationNote || '' } : {}),
          },
        ]
      })
    ),
  }
}

function HealthPanel({ themes, collections, templates, themeTemplateIds, collectionTemplateIds, onReload }) {
  const { t } = useTranslation()
  const issues = useMemo(() => {
    const links = []
    for (const [parentId, ids] of themeTemplateIds) {
      for (const templateId of ids) links.push({ kind: 'theme', parentId, templateId })
    }
    for (const [parentId, ids] of collectionTemplateIds) {
      for (const templateId of ids) links.push({ kind: 'collection', parentId, templateId })
    }
    return checkContentHealth({
      themes,
      collections,
      templateIds: templates.map(tpl => tpl.id),
      links,
    })
  }, [themes, collections, templates, themeTemplateIds, collectionTemplateIds])

  return (
    <div className="admin-card content-health">
      <div className="admin-actions" style={{ justifyContent: 'space-between' }}>
        <strong>{t('admin.content.healthTitle')}</strong>
        <button className="admin-btn secondary small" onClick={onReload}>
          {t('admin.content.healthReload')}
        </button>
      </div>
      {issues.length === 0 ? (
        <div className="admin-empty">{t('admin.content.healthOk')}</div>
      ) : (
        <ul className="content-health-list">
          {issues.map((issue, index) => (
            <li key={`${issue.code}-${issue.kind}-${issue.id}-${issue.detail || ''}-${index}`}>
              <span className={`content-health-code ${issue.code}`}>
                {t(`admin.content.issues.${issue.code}`, issue.code)}
              </span>
              <span className="content-health-detail">
                {issue.kind} · {issue.detail || issue.id}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** 区块类型 → i18n 后缀(与 admin.content.kind* 对应) */
const SECTION_KIND_LABEL = {
  featured: 'kindFeatured',
  popular: 'kindPopular',
  latest: 'kindLatest',
  themes: 'kindThemes',
  collections: 'kindCollections',
  theme: 'kindTheme',
  collection: 'kindCollection',
}

/**
 * 首页区块配置面板。
 *
 * 编辑在本地草稿里进行(增删改排序),点「保存」才整组提交 ——
 * 与关联表编辑一致,避免每次点按都打一次数据库。
 */
function HomeSectionsPanel({ content, themes, collections }) {
  const { t, i18n } = useTranslation()
  const [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // 进入面板时把已保存配置复制成草稿;保存成功后重新同步
  const sections = draft ?? content.homeSections ?? []

  const update = (index, patch) => {
    const next = sections.map((s, i) => (i === index ? { ...s, ...patch } : s))
    setDraft(next)
  }

  const move = (index, delta) => {
    const target = index + delta
    if (target < 0 || target >= sections.length) return
    const next = [...sections]
    ;[next[index], next[target]] = [next[target], next[index]]
    setDraft(next.map((s, i) => ({ ...s, sortOrder: i })))
  }

  const add = () => {
    setDraft([
      ...sections,
      {
        kind: 'popular',
        sourceId: null,
        title: '',
        subtitle: '',
        limitCount: DEFAULT_SECTION_LIMIT,
        isEnabled: true,
        sortOrder: sections.length,
      },
    ])
  }

  const remove = index => {
    setDraft(sections.filter((_, i) => i !== index).map((s, i) => ({ ...s, sortOrder: i })))
  }

  const save = async () => {
    setSaving(true)
    setError('')
    try {
      const res = await content.saveHomeSections(sections)
      if (!res.ok) {
        const first = res.errors?.[0]
        setError(first?.detail || t(`admin.content.errors.${first?.code}`, first?.code || 'unknown'))
        return
      }
      setDraft(null)
    } finally {
      setSaving(false)
    }
  }

  const sourceOptions = kind => (kind === 'theme' ? themes : collections)

  return (
    <div className="admin-card content-sections">
      <div className="admin-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <div>
          <strong>{t('admin.content.homeSections')}</strong>
          <p className="admin-hint">{t('admin.content.sectionHint')}</p>
        </div>
        <button className="admin-btn primary" onClick={add}>
          <Plus size={14} aria-hidden="true" />
          {t('admin.content.addSection')}
        </button>
      </div>

      {sections.length === 0 ? (
        <div className="admin-empty">{t('admin.content.sectionsEmpty')}</div>
      ) : (
        <ul className="content-section-list">
          {sections.map((section, index) => {
            const needsSource = HOME_SECTION_SOURCE_KINDS.includes(section.kind)
            return (
              <li key={section.id || `new-${index}`} className="content-section-row">
                <div className="content-section-main">
                  <label>
                    <span>{t('admin.content.sectionKind')}</span>
                    <select
                      value={section.kind}
                      onChange={e =>
                        update(index, {
                          kind: e.target.value,
                          // 切到聚合型时清掉 sourceId,避免违反 DB 约束
                          sourceId: HOME_SECTION_SOURCE_KINDS.includes(e.target.value)
                            ? section.sourceId
                            : null,
                        })
                      }
                    >
                      {HOME_SECTION_KINDS.map(k => (
                        <option key={k} value={k}>
                          {t(`admin.content.${SECTION_KIND_LABEL[k]}`)}
                        </option>
                      ))}
                    </select>
                  </label>

                  {needsSource && (
                    <label>
                      <span>{t('admin.content.sectionSource')}</span>
                      <select
                        value={section.sourceId || ''}
                        onChange={e => update(index, { sourceId: e.target.value || null })}
                      >
                        <option value="">—</option>
                        {sourceOptions(section.kind).map(item => (
                          <option key={item.id} value={item.id}>
                            {localizedContentText(item, i18n.language).title}
                            {item.status !== CONTENT_STATUS.PUBLISHED ? ' (draft)' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  <label>
                    <span>{t('admin.content.sectionTitle')}</span>
                    <input
                      className="admin-input"
                      value={section.title || ''}
                      placeholder={t('admin.content.sectionTitleHint')}
                      onChange={e => update(index, { title: e.target.value })}
                    />
                  </label>

                  <label>
                    <span>{t('admin.content.sectionLimit')}</span>
                    <input
                      className="admin-input"
                      type="number"
                      min="1"
                      max="50"
                      value={section.limitCount}
                      onChange={e => update(index, { limitCount: e.target.value })}
                    />
                  </label>

                  <label className="content-section-check">
                    <input
                      type="checkbox"
                      checked={section.isEnabled !== false}
                      onChange={e => update(index, { isEnabled: e.target.checked })}
                    />
                    <span>{t('admin.content.sectionEnabled')}</span>
                  </label>
                </div>

                <div className="content-section-actions">
                  <button
                    className="admin-btn secondary small"
                    onClick={() => move(index, -1)}
                    disabled={index === 0}
                    aria-label={t('admin.content.moveUp')}
                  >
                    <ArrowUp size={14} />
                  </button>
                  <button
                    className="admin-btn secondary small"
                    onClick={() => move(index, 1)}
                    disabled={index === sections.length - 1}
                    aria-label={t('admin.content.moveDown')}
                  >
                    <ArrowDown size={14} />
                  </button>
                  <button
                    className="admin-btn secondary small"
                    onClick={() => remove(index)}
                    aria-label={t('admin.content.removeSection')}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {error && (
        <p className="content-section-error" role="alert">
          {error}
        </p>
      )}

      <div className="admin-actions" style={{ justifyContent: 'flex-end' }}>
        <button className="admin-btn primary" onClick={save} disabled={saving || draft === null}>
          {t('admin.content.saveSections')}
        </button>
      </div>
    </div>
  )
}

/**
 * 关联对象编辑器(子主题 / 相关合集共用)。
 *
 * 与模板关联编辑同构:左侧是已选项(可上下移动、移除),右侧是候选搜索。
 * 保存时整组提交 —— 与 setLinks 一样,不做逐条增删的中间态。
 *
 * 子主题额外做两件事:
 *   - 排除自己(不能是自己的子主题);
 *   - 排除「已经是别人子主题」的主题(DB 触发器也会拒绝,这里提前挡住,
 *     避免用户点了保存才看到数据库报错)。
 */
function ContentRelationEditor({
  title: _title,
  hint,
  selectedIds,
  candidates,
  resolveLabel,
  onSave,
  onClose,
  busy,
}) {
  const { t } = useTranslation()
  const [ids, setIds] = useState(selectedIds)
  const [search, setSearch] = useState('')

  const chosen = new Set(ids.map(String))
  const q = search.trim().toLowerCase()
  const visible = (candidates || [])
    .filter(item => !chosen.has(String(item.id)))
    .filter(item => !q || resolveLabel(item).toLowerCase().includes(q))
    .slice(0, 30)

  const move = (index, delta) => {
    const target = index + delta
    if (target < 0 || target >= ids.length) return
    const next = [...ids]
    ;[next[index], next[target]] = [next[target], next[index]]
    setIds(next)
  }

  return (
    <div className="content-link-editor">
      <p className="admin-hint">{hint}</p>
      <div className="content-link-current">
        <strong>{t('admin.content.selected', { n: ids.length })}</strong>
        {ids.length === 0 && <span className="admin-template-sub">{t('admin.content.noLinks')}</span>}
        {ids.map((id, index) => {
          const item = (candidates || []).find(x => String(x.id) === String(id))
          return (
            <div key={id} className="content-link-row">
              <span>{item ? resolveLabel(item) : id}</span>
              <span className="content-link-actions">
                <button
                  className="admin-btn secondary small"
                  onClick={() => move(index, -1)}
                  disabled={index === 0}
                  aria-label={t('admin.content.moveUp')}
                >
                  <ArrowUp size={12} />
                </button>
                <button
                  className="admin-btn secondary small"
                  onClick={() => move(index, 1)}
                  disabled={index === ids.length - 1}
                  aria-label={t('admin.content.moveDown')}
                >
                  <ArrowDown size={12} />
                </button>
                <button
                  className="admin-btn secondary small"
                  onClick={() => setIds(ids.filter(x => x !== id))}
                  aria-label={t('admin.content.removeSection')}
                >
                  <X size={12} />
                </button>
              </span>
            </div>
          )
        })}
      </div>

      <input
        className="admin-input"
        value={search}
        onChange={e => setSearch(e.target.value)}
        placeholder={t('admin.content.searchTemplates')}
        aria-label={t('admin.content.searchTemplates')}
      />
      <div className="content-link-candidates">
        {visible.length === 0 ? (
          <span className="admin-template-sub">{t('admin.content.noCandidates')}</span>
        ) : (
          visible.map(item => (
            <button
              key={item.id}
              className="admin-btn secondary small"
              onClick={() => setIds([...ids, String(item.id)])}
            >
              + {resolveLabel(item)}
            </button>
          ))
        )}
      </div>

      <div className="admin-actions" style={{ justifyContent: 'flex-end' }}>
        <button className="admin-btn secondary" onClick={onClose}>
          {t('admin.cancel')}
        </button>
        <button className="admin-btn primary" onClick={() => onSave(ids)} disabled={busy}>
          {t('admin.save')}
        </button>
      </div>
    </div>
  )
}

/**
 * FeaturedTemplatesPanel — 精选资源(人工策展单张图纸)的后台编辑卡(0032)。
 *
 * 复用 ContentRelationEditor 的「已选列表 + 搜索候选」交互:草稿在编辑器内,
 * 保存时整组提交(setFeaturedTemplates),失败保留草稿不假成功。
 * 模板候选来自 cloudStore.templates(不重复发模板查询);关系只存 id+排序,
 * 删除的模板经 cascade 清理,重载后列表如实反映。
 */
function FeaturedTemplatesPanel({ content, templates, templateName }) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // 云端未配置:精选是云端运营数据,不渲染写入口(避免本地误以为可编辑)
  if (!content.enabled) return null

  const ordered = content.featuredTemplateIds || []

  const save = async ids => {
    setBusy(true)
    setError('')
    try {
      const res = await content.setFeaturedTemplates(ids)
      if (res.ok) {
        setEditing(false)
        return
      }
      // 失败时保留草稿,并明确告诉管理员原因(权限/网络/校验)
      const first = res.errors?.[0]
      setError(first?.detail || t(`admin.content.errors.${first?.code}`, first?.code || 'unknown'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="admin-card content-featured">
      <div className="admin-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <div>
          <strong>{t('admin.content.featuredTemplates')}</strong>
          <p className="admin-hint">{t('admin.content.featuredHint')}</p>
        </div>
        <button
          className="admin-btn primary"
          onClick={() => {
            setError('')
            setEditing(true)
          }}
        >
          <Plus size={14} aria-hidden="true" />
          {t('admin.content.editFeatured')}
        </button>
      </div>

      {ordered.length === 0 ? (
        <div className="admin-empty">{t('admin.content.featuredEmpty')}</div>
      ) : (
        <ul className="content-link-current">
          {ordered.map((id, index) => {
            const item = (templates || []).find(x => String(x.id) === String(id))
            return (
              <li key={id} className="content-link-row">
                <span>
                  {index + 1}. {item ? templateName(item) : id}
                </span>
              </li>
            )
          })}
        </ul>
      )}

      {editing && (
        <ContentModal
          title={t('admin.content.editFeatured')}
          onClose={() => {
            if (!busy) setEditing(false)
          }}
        >
          {error && (
            <p className="content-section-error" role="alert">
              {error}
            </p>
          )}
          <ContentRelationEditor
            hint={t('admin.content.featuredEditorHint')}
            selectedIds={ordered}
            candidates={templates}
            resolveLabel={templateName}
            busy={busy}
            onClose={() => setEditing(false)}
            onSave={save}
          />
        </ContentModal>
      )}
    </div>
  )
}

export default function ContentManager({ cloudStore }) {
  const { t, i18n } = useTranslation()
  const content = useGalleryContent()
  const [kind, setKind] = useState('theme')
  const [editing, setEditing] = useState(null) // { kind, id|null, form }
  const [deleting, setDeleting] = useState(null)
  const [linksFor, setLinksFor] = useState(null) // { kind, id, ids }
  const [linkSearch, setLinkSearch] = useState('')
  const [formError, setFormError] = useState('')
  // 内容保存成功后置位:快照只在部署时重建,发布/改动内容后需要一次部署才会
  // 反映到分享卡片与静态正文。不提示的话管理员会以为已经生效。
  const [snapshotStale, setSnapshotStale] = useState(false)
  // 主题嵌套编辑(0027):{ mode: 'children'|'collections', id, title }
  const [nestingFor, setNestingFor] = useState(null)
  const [nestingBusy, setNestingBusy] = useState(false)

  const templates = cloudStore?.templates || []
  const list = kind === 'theme' ? content.themes : content.collections
  const linkMap = kind === 'theme' ? content.themeTemplateIds : content.collectionTemplateIds

  const templateName = tpl =>
    tpl.name ? tpl.nameZh || tpl.name : t(`templates.names.${tpl.nameKey}`, tpl.nameKey)

  const openCreate = () => {
    setFormError('')
    setEditing({ kind, id: null, form: emptyForm(kind) })
  }
  const openEdit = item => {
    setFormError('')
    setEditing({ kind, id: item.id, form: contentToForm(item) })
  }

  const submit = async () => {
    if (!editing) return
    setFormError('')
    const input = formToInput(editing.form)
    const res = editing.id
      ? await content.updateContent(editing.kind, editing.id, input)
      : await content.createContent(editing.kind, input)
    if (!res.ok) {
      const first = res.errors?.[0]
      setFormError(first?.detail || t(`admin.content.errors.${first?.code}`, first?.code || 'unknown'))
      return
    }
    setEditing(null)
    setSnapshotStale(true)
  }

  const confirmDelete = async () => {
    if (!deleting) return
    await content.deleteContent(deleting.kind, deleting.id)
    setDeleting(null)
    setSnapshotStale(true)
  }

  const saveLinks = async () => {
    if (!linksFor) return
    const res = await content.setLinks(linksFor.kind, linksFor.id, linksFor.ids)
    if (res.ok) setLinksFor(null)
  }

  const moveLink = (index, delta) => {
    setLinksFor(prev => {
      if (!prev) return prev
      const next = [...prev.ids]
      const target = index + delta
      if (target < 0 || target >= next.length) return prev
      ;[next[index], next[target]] = [next[target], next[index]]
      return { ...prev, ids: next }
    })
  }

  /**
   * 子主题候选:排除自己,以及「已经是别人子主题」的主题。
   * 深度限制是两层的 —— 已经是子主题的不能再当父主题。
   */
  const childThemeCandidates = useMemo(() => {
    if (nestingFor?.mode !== 'children') return []
    const takenAsChild = new Set()
    for (const ids of content.childThemeIds?.values?.() || []) {
      for (const id of ids) takenAsChild.add(String(id))
    }
    return (content.themes || [])
      .filter(item => String(item.id) !== String(nestingFor.id))
      .filter(item => !takenAsChild.has(String(item.id)))
      .filter(
        item => !(content.childThemeIds?.get(nestingFor.id) || []).map(String).includes(String(item.id))
      )
  }, [nestingFor, content.themes, content.childThemeIds])

  const saveNesting = async ids => {
    if (!nestingFor) return
    setNestingBusy(true)
    try {
      const res =
        nestingFor.mode === 'children'
          ? await content.setThemeChildren(nestingFor.id, ids)
          : await content.setThemeCollections(nestingFor.id, ids)
      if (res.ok) setNestingFor(null)
    } finally {
      setNestingBusy(false)
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: templates 变化时才重算候选;linkSearch/linksFor 已包含在依赖中
  const linkCandidates = useMemo(() => {
    if (!linksFor) return []
    const chosen = new Set(linksFor.ids.map(String))
    const q = linkSearch.trim().toLowerCase()
    return templates
      .filter(tpl => !chosen.has(String(tpl.id)))
      .filter(tpl => !q || templateName(tpl).toLowerCase().includes(q))
      .slice(0, 30)
  }, [linksFor, linkSearch, templates])

  return (
    <div>
      {snapshotStale && (
        <div className="admin-notice" role="status">
          <span>{t('admin.content.snapshotStale')}</span>
          <button type="button" className="admin-btn secondary" onClick={() => setSnapshotStale(false)}>
            {t('admin.content.snapshotStaleDismiss')}
          </button>
        </div>
      )}

      <HomeSectionsPanel content={content} themes={content.themes} collections={content.collections} />

      <FeaturedTemplatesPanel content={content} templates={templates} templateName={templateName} />

      <HealthPanel
        themes={content.themes}
        collections={content.collections}
        templates={templates}
        themeTemplateIds={content.themeTemplateIds}
        collectionTemplateIds={content.collectionTemplateIds}
        onReload={content.reload}
      />

      <div className="admin-card">
        <div className="admin-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div className="content-kind-tabs">
            <button
              className={`admin-btn ${kind === 'theme' ? 'primary' : 'secondary'} small`}
              onClick={() => setKind('theme')}
            >
              {t('admin.content.themes')}
            </button>
            <button
              className={`admin-btn ${kind === 'collection' ? 'primary' : 'secondary'} small`}
              onClick={() => setKind('collection')}
            >
              {t('admin.content.collections')}
            </button>
          </div>
          <button className="admin-btn primary" onClick={openCreate}>
            <Plus size={14} aria-hidden="true" />
            {kind === 'theme' ? t('admin.content.addTheme') : t('admin.content.addCollection')}
          </button>
        </div>
      </div>

      {content.loading ? (
        <div className="admin-empty">{t('gallery.discovery.loading')}</div>
      ) : list.length === 0 ? (
        <div className="admin-empty">{t('admin.content.empty')}</div>
      ) : (
        <div className="admin-list">
          {list.map(item => {
            const text = localizedContentText(item, i18n.language)
            const ids = linkMap.get(item.id) || []
            return (
              <div key={item.id} className="admin-template-row content-row">
                <div className="content-row-main">
                  <div className="admin-template-name">
                    {text.title}
                    <span className={`content-status ${item.status}`}>
                      {t(`admin.content.status.${item.status}`)}
                    </span>
                    {item.isFeatured && (
                      <span className="content-status featured">{t('admin.content.featured')}</span>
                    )}
                  </div>
                  <div className="admin-template-sub">
                    /{item.slug} · {t('admin.content.linkCount', { n: ids.length })}
                    {' · '}sort {item.sortOrder}
                  </div>
                </div>
                <div className="admin-actions">
                  <button
                    className="admin-btn secondary small"
                    onClick={() => {
                      setLinkSearch('')
                      setLinksFor({ kind, id: item.id, ids: [...ids] })
                    }}
                  >
                    {t('admin.content.manageLinks')}
                  </button>
                  {kind === 'theme' && (
                    <>
                      <button
                        className="admin-btn secondary small"
                        onClick={() => setNestingFor({ mode: 'children', id: item.id, title: text.title })}
                      >
                        {t('admin.content.manageChildThemes')}
                      </button>
                      <button
                        className="admin-btn secondary small"
                        onClick={() => setNestingFor({ mode: 'collections', id: item.id, title: text.title })}
                      >
                        {t('admin.content.manageThemeCollections')}
                      </button>
                    </>
                  )}
                  <button className="admin-btn secondary small" onClick={() => openEdit(item)}>
                    {t('admin.editTemplate')}
                  </button>
                  <button
                    className="admin-btn danger small"
                    onClick={() => setDeleting({ kind, id: item.id, title: text.title })}
                  >
                    {t('admin.delete')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {editing && (
        <ContentModal
          title={
            editing.id
              ? editing.kind === 'theme'
                ? t('admin.content.editTheme')
                : t('admin.content.editCollection')
              : editing.kind === 'theme'
                ? t('admin.content.addTheme')
                : t('admin.content.addCollection')
          }
          onClose={() => setEditing(null)}
        >
          <ContentForm
            kind={editing.kind}
            form={editing.form}
            onChange={form => setEditing(prev => ({ ...prev, form }))}
          />
          {formError && (
            <div className="admin-error" role="alert">
              {formError}
            </div>
          )}
          <div className="admin-actions" style={{ justifyContent: 'flex-end' }}>
            <button className="admin-btn secondary" onClick={() => setEditing(null)}>
              {t('admin.cancel')}
            </button>
            <button className="admin-btn primary" onClick={submit}>
              {t('admin.save')}
            </button>
          </div>
        </ContentModal>
      )}

      {deleting && (
        <ContentModal
          title={t('admin.delete')}
          onClose={() => setDeleting(null)}
          dismissible={false}
          role="alertdialog"
        >
          <p>{t('admin.content.deleteHint', { name: deleting.title })}</p>
          <div className="admin-actions" style={{ justifyContent: 'flex-end' }}>
            <button className="admin-btn secondary" autoFocus onClick={() => setDeleting(null)}>
              {t('admin.cancel')}
            </button>
            <button className="admin-btn danger" onClick={confirmDelete}>
              {t('admin.delete')}
            </button>
          </div>
        </ContentModal>
      )}

      {nestingFor && (
        <ContentModal
          title={
            nestingFor.mode === 'children'
              ? t('admin.content.manageChildThemes')
              : t('admin.content.manageThemeCollections')
          }
          onClose={() => setNestingFor(null)}
        >
          <p className="admin-template-sub">{nestingFor.title}</p>
          <ContentRelationEditor
            selectedIds={
              nestingFor.mode === 'children'
                ? content.childThemeIds?.get(nestingFor.id) || []
                : content.themeCollectionIds?.get(nestingFor.id) || []
            }
            candidates={nestingFor.mode === 'children' ? childThemeCandidates : content.collections || []}
            resolveLabel={item => localizedContentText(item, i18n.language).title}
            hint={
              nestingFor.mode === 'children'
                ? t('admin.content.childThemesHint')
                : t('admin.content.themeCollectionsHint')
            }
            onSave={saveNesting}
            onClose={() => setNestingFor(null)}
            busy={nestingBusy}
          />
        </ContentModal>
      )}

      {linksFor && (
        <ContentModal title={t('admin.content.manageLinks')} onClose={() => setLinksFor(null)}>
          <div className="content-link-editor">
            <div className="content-link-current">
              <strong>{t('admin.content.selected', { n: linksFor.ids.length })}</strong>
              {linksFor.ids.length === 0 && (
                <span className="admin-template-sub">{t('admin.content.noLinks')}</span>
              )}
              {linksFor.ids.map((templateId, index) => {
                const tpl = templates.find(x => String(x.id) === String(templateId))
                return (
                  <div key={templateId} className="content-link-row">
                    <span>{tpl ? templateName(tpl) : templateId}</span>
                    <span className="content-link-actions">
                      <button
                        className="admin-btn secondary small"
                        onClick={() => moveLink(index, -1)}
                        aria-label="up"
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        className="admin-btn secondary small"
                        onClick={() => moveLink(index, 1)}
                        aria-label="down"
                      >
                        <ArrowDown size={13} />
                      </button>
                      <button
                        className="admin-btn danger small"
                        onClick={() =>
                          setLinksFor(prev => ({ ...prev, ids: prev.ids.filter(x => x !== templateId) }))
                        }
                        aria-label="remove"
                      >
                        <Trash2 size={13} />
                      </button>
                    </span>
                  </div>
                )
              })}
            </div>

            <input
              className="admin-input"
              placeholder={t('admin.content.searchTemplates')}
              value={linkSearch}
              onChange={e => setLinkSearch(e.target.value)}
            />
            <div className="content-link-candidates">
              {linkCandidates.map(tpl => (
                <button
                  key={tpl.id}
                  className="admin-btn secondary small"
                  onClick={() => setLinksFor(prev => ({ ...prev, ids: [...prev.ids, String(tpl.id)] }))}
                >
                  + {templateName(tpl)}
                </button>
              ))}
              {linkCandidates.length === 0 && (
                <span className="admin-template-sub">{t('admin.content.noCandidates')}</span>
              )}
            </div>
          </div>
          <div className="admin-actions" style={{ justifyContent: 'flex-end' }}>
            <button className="admin-btn secondary" onClick={() => setLinksFor(null)}>
              {t('admin.cancel')}
            </button>
            <button className="admin-btn primary" onClick={saveLinks}>
              {t('admin.save')}
            </button>
          </div>
        </ContentModal>
      )}
    </div>
  )
}

function ContentForm({ kind, form, onChange }) {
  const { t } = useTranslation()
  const set = patch => onChange({ ...form, ...patch })
  const setTr = (lang, patch) =>
    onChange({
      ...form,
      translations: { ...form.translations, [lang]: { ...form.translations[lang], ...patch } },
    })

  return (
    <div className="content-form">
      <div className="admin-field">
        <label>{t('admin.content.slug')}</label>
        <input
          className="admin-input"
          value={form.slug}
          onChange={e => set({ slug: e.target.value })}
          placeholder="spring-animals"
        />
        <span className="admin-template-sub">{t('admin.content.slugHint')}</span>
      </div>
      <div className="admin-field">
        <label>{t('admin.content.title')}</label>
        <input className="admin-input" value={form.title} onChange={e => set({ title: e.target.value })} />
      </div>
      <div className="admin-field">
        <label>{t('admin.content.description')}</label>
        <textarea
          className="admin-input"
          rows={2}
          value={form.description}
          onChange={e => set({ description: e.target.value })}
        />
      </div>
      {kind === 'collection' && (
        <div className="admin-field">
          <label>{t('admin.content.curationNote')}</label>
          <textarea
            className="admin-input"
            rows={2}
            value={form.curationNote}
            onChange={e => set({ curationNote: e.target.value })}
          />
        </div>
      )}
      <div className="admin-field">
        <label>{t('admin.content.coverUrl')}</label>
        <input
          className="admin-input"
          value={form.coverUrl}
          onChange={e => set({ coverUrl: e.target.value })}
        />
        <span className="admin-template-sub">{t('admin.content.coverHint')}</span>
      </div>
      <div className="content-form-row">
        <div className="admin-field">
          <label>{t('admin.content.statusLabel')}</label>
          <select className="admin-input" value={form.status} onChange={e => set({ status: e.target.value })}>
            <option value={CONTENT_STATUS.DRAFT}>{t('admin.content.status.draft')}</option>
            <option value={CONTENT_STATUS.PUBLISHED}>{t('admin.content.status.published')}</option>
          </select>
        </div>
        <div className="admin-field">
          <label>{t('admin.content.sortOrder')}</label>
          <input
            className="admin-input"
            type="number"
            value={form.sortOrder}
            onChange={e => set({ sortOrder: e.target.value })}
          />
        </div>
        <label className="admin-checkbox">
          <input
            type="checkbox"
            checked={form.isFeatured}
            onChange={e => set({ isFeatured: e.target.checked })}
          />
          {t('admin.content.featured')}
        </label>
      </div>

      {LANGS.map(({ code, label }) => (
        <fieldset key={code} className="content-form-lang">
          <legend>{label}</legend>
          <div className="admin-field">
            <label>{t('admin.content.title')}</label>
            <input
              className="admin-input"
              value={form.translations[code]?.title || ''}
              onChange={e => setTr(code, { title: e.target.value })}
            />
          </div>
          <div className="admin-field">
            <label>{t('admin.content.description')}</label>
            <textarea
              className="admin-input"
              rows={2}
              value={form.translations[code]?.description || ''}
              onChange={e => setTr(code, { description: e.target.value })}
            />
          </div>
          {kind === 'collection' && (
            <div className="admin-field">
              <label>{t('admin.content.curationNote')}</label>
              <textarea
                className="admin-input"
                rows={2}
                value={form.translations[code]?.curationNote || ''}
                onChange={e => setTr(code, { curationNote: e.target.value })}
              />
            </div>
          )}
        </fieldset>
      ))}
    </div>
  )
}
