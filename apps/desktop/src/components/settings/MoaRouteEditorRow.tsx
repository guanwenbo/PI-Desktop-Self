/**
 * One editable route row inside the MoA configuration dialog: route name,
 * model picker, thinking ladder and remove button.
 */
import { useTranslation } from "react-i18next";
import type { MoaConfig, MoaRoute, ThinkingLevel } from "@pi-desktop/shared";
import { clampedStrategyReferenceThinking } from "../../lib/strategy-reference";
import { Button, Field, Input, cx } from "../ui";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { removeRoute, updateRoute } from "./moa-settings";
import {
  decodeModelValue,
  encodeModelValue,
  modelLabelFor,
  modelSelectOptions,
  thinkingChoice,
  type MoaTranslate,
  type ThinkingLevelsFor,
} from "./moa-dialog";

export type MoaRouteEditorRowProps = {
  groupId: string;
  route: MoaRoute;
  primary: boolean;
  modelOptions: ReadonlyArray<{ id: string; label: string }>;
  thinkingLevelsFor: ThinkingLevelsFor;
  saving: boolean;
  onEdit: (update: (current: MoaConfig) => MoaConfig) => void;
};

export function MoaRouteEditorRow({
  groupId,
  route,
  primary,
  modelOptions,
  thinkingLevelsFor,
  saving,
  onEdit,
}: MoaRouteEditorRowProps) {
  const { t } = useTranslation();
  const modelValue = encodeModelValue(route.providerId, route.modelId);
  const thinking = thinkingChoice(
    thinkingLevelsFor,
    clampedStrategyReferenceThinking,
    route.providerId,
    route.modelId,
    route.thinkingLevel,
  );
  const modelLabel = modelLabelFor(modelOptions, route.providerId, route.modelId);
  const translate: MoaTranslate = (key, options) => t(key, options);

  const changeModel = (value: string) => {
    const { providerId, modelId } = decodeModelValue(value);
    const nextThinking = route.thinkingLevel
      ? thinkingChoice(
          thinkingLevelsFor,
          clampedStrategyReferenceThinking,
          providerId,
          modelId,
          route.thinkingLevel,
        ).value
      : undefined;
    onEdit((current) =>
      updateRoute(current, groupId, route.id, {
        providerId,
        modelId,
        ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
      }),
    );
  };

  const changeThinking = (value: ThinkingLevel) => {
    const clamped = thinkingChoice(
      thinkingLevelsFor,
      clampedStrategyReferenceThinking,
      route.providerId,
      route.modelId,
      value,
    ).value;
    onEdit((current) => updateRoute(current, groupId, route.id, { thinkingLevel: clamped }));
  };

  return (
    <li className="moa-route-row">
      <span className={cx("moa-route-badge", primary && "is-primary")}>
        {t(primary ? "settings.moa.routePrimaryBadge" : "settings.moa.routeReferenceBadge")}
      </span>
      <div className="moa-route-field moa-route-field-id">
        <Field label={t("settings.moa.routeId")}>
          <Input
            value={route.id}
            disabled={saving}
            onChange={(event) =>
              onEdit((current) =>
                updateRoute(current, groupId, route.id, { id: event.target.value }),
              )
            }
          />
        </Field>
      </div>
      <div className="moa-route-field moa-route-field-model">
        <Field label={t("settings.moa.routeModel")}>
          <SettingsMenuSelect
            label={`${t("settings.moa.routeModel")} · ${route.id}`}
            value={modelValue}
            options={modelSelectOptions(modelOptions, modelValue, translate)}
            onChange={changeModel}
            disabled={saving}
            busy={saving}
            fullWidth
          />
        </Field>
      </div>
      <div className="moa-route-field moa-route-field-thinking">
        <Field label={t("settings.moa.routeThinking")}>
          <SettingsMenuSelect
            label={`${t("settings.moa.routeThinking")} · ${route.id}`}
            value={thinking.value}
            options={thinking.levels.map((level) => ({ id: level, label: level }))}
            onChange={(value) => changeThinking(value as ThinkingLevel)}
            disabled={saving}
            busy={saving}
          />
        </Field>
      </div>
      <Button
        size="sm"
        variant="secondary"
        disabled={saving}
        aria-label={t("settings.moa.removeRoute", { model: modelLabel })}
        onClick={() => onEdit((current) => removeRoute(current, groupId, route.id))}
      >
        ×
      </Button>
    </li>
  );
}
