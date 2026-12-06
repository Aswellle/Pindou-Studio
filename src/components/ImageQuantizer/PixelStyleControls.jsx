import { useTranslation } from 'react-i18next'
import { PIXEL_STYLE_IDS } from '../../services/imageStyles/pixelStylePresets.js'

const MODES = ['photo', 'chibi']

// 同一只原创小狐狸，五组色样；示意风格的色块与轮廓，不借用游戏素材。
const SWATCH = [
  '............',
  '..11....11..',
  '..121..121..',
  '..13311331..',
  '..13333331..',
  '.1334334331.',
  '.1351331531.',
  '.1555115551.',
  '..15555551..',
  '...111111...',
  '............',
]
const THREADS = {
  polished: ['#493349', '#e8a3a1', '#d8774a', '#f4ac63', '#ffdfae'],
  stardew: ['#624636', '#da9d78', '#bd7444', '#e3a35f', '#f6e5b5'],
  retro: ['#30334d', '#e97744', '#e97744', '#ffcb63', '#fff0ba'],
  chibi: ['#633751', '#f6a0b7', '#ed7a80', '#ffa995', '#fff0c6'],
  sprite: ['#292943', '#bd5469', '#d26a45', '#ef9946', '#f8e0ad'],
}

function PixelSwatch({ styleId }) {
  return (
    <svg
      className="quantizer-style-swatch"
      viewBox="0 0 12 11"
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      {SWATCH.flatMap((row, y) =>
        Array.from(row, (cell, x) =>
          cell === '.' ? null : (
            <rect
              key={y * 12 + x}
              x={x}
              y={y}
              width="1"
              height="1"
              fill={THREADS[styleId][Number(cell) - 1]}
            />
          )
        )
      )}
    </svg>
  )
}

export function QuantizerModeSwitch({ value, onChange, disabled }) {
  const { t } = useTranslation()
  return (
    <div className="quantizer-mode-bar">
      <fieldset className="quantizer-mode-switch" disabled={disabled}>
        <legend className="quantizer-choice-input">{t('quantizer.renderMode.label')}</legend>
        {MODES.map(id => (
          <label key={id}>
            <input
              type="radio"
              className="quantizer-choice-input"
              name="quantizer-render-mode"
              value={id}
              checked={value === id}
              onChange={() => onChange(id)}
            />
            <span className="quantizer-mode-tab">{t(`quantizer.renderMode.${id}.title`)}</span>
          </label>
        ))}
      </fieldset>
      <p>{t(`quantizer.renderMode.${value}.description`)}</p>
    </div>
  )
}

export function PixelStylePicker({ value, onChange, disabled }) {
  const { t } = useTranslation()
  return (
    <fieldset className="quantizer-style-picker" disabled={disabled}>
      <legend>{t('quantizer.pixelStyles.label')}</legend>
      <div className="quantizer-style-list">
        {PIXEL_STYLE_IDS.map(id => (
          <label key={id}>
            <input
              type="radio"
              className="quantizer-choice-input"
              name="quantizer-pixel-style"
              value={id}
              checked={value === id}
              onChange={() => onChange(id)}
              aria-label={t(`quantizer.pixelStyles.${id}.title`)}
              aria-describedby={`quantizer-style-description-${id}`}
            />
            <span className="quantizer-style-card">
              <PixelSwatch styleId={id} />
              <strong>{t(`quantizer.pixelStyles.${id}.title`)}</strong>
              <span id={`quantizer-style-description-${id}`}>
                {t(`quantizer.pixelStyles.${id}.description`)}
              </span>
              <span className="quantizer-style-check" aria-hidden="true">
                ✓
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
