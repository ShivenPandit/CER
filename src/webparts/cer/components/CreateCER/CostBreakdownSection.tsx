import React, { useEffect } from "react";
import { Calculator, AlertCircle } from "lucide-react";
import { ICERProposal } from "../../models/CERModel";
import { FormErrors, hasEnteredCostBreakdown } from "../../utils/cerValidation";

interface ICostBreakdownSectionProps {
  formData: ICERProposal;
  onChange: (field: keyof ICERProposal, value: any) => void;
  onBlur?: (field: keyof ICERProposal) => void;
  errors?: FormErrors;
  touched?: Record<string, boolean>;
  isReadOnly?: boolean;
}

/**
 * What: Section D CAPEX Cost Breakdown grid (`Engineering`, `Surface Facilities`, `Commissioning`, `Wells/Pre-op`, `Others`) with live variance reconciliation against Amount of CER.
 * Why: Gives owners real-time feedback if itemized capital breakdown totals deviate from the requested CER sanction amount.
 * When: Rendered inside `CreateCERView` and `ChangeCERView`.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-26 13:24 IST
 */
export const CostBreakdownSection: React.FC<ICostBreakdownSectionProps> = ({
  formData,
  onChange,
  onBlur,
  errors = {},
  touched = {},
  isReadOnly = false,
}) => {
  const engineer = Number(formData.engineer || 0);
  const s_fac = Number(formData.s_fac || 0);
  const comis = Number(formData.comis || 0);
  const wells = Number(formData.wells !== undefined && formData.wells !== null ? formData.wells : ((formData as any).wellsCost !== undefined && (formData as any).wellsCost !== null ? (formData as any).wellsCost : (formData.preop || 0)));
  const others = Number(formData.others || 0);
  const computedTotal = engineer + s_fac + comis + wells + others;

  useEffect(() => {
    if (computedTotal > 0 || (Number(formData.total || 0) > 0 && computedTotal !== formData.total)) {
      onChange("total", computedTotal);
    }
  }, [computedTotal]);

  const cerAmount = Number(formData.amount || 0);
  const hasUserEnteredSectionD = hasEnteredCostBreakdown(formData) || computedTotal > 0;
  const isBalanced = cerAmount > 0 && Math.abs(cerAmount - computedTotal) <= 0.01;

  const diff = computedTotal - cerAmount;
  const isINR = formData.currency === "INR";
  const currSymbol = isINR ? "₹" : "$";
  const currUnit = isINR ? "" : " mm";
  const diffSign = diff > 0 ? "+" : "-";
  const diffFormatted = `${diffSign}${currSymbol}${Math.abs(diff).toLocaleString()}${currUnit}`;
  const totalFormatted = `${currSymbol}${computedTotal.toLocaleString()}${currUnit}`;
  const cerAmountFormatted = `${currSymbol}${cerAmount.toLocaleString()}${currUnit}`;

  const hasMismatch = (hasUserEnteredSectionD || Boolean(errors.total || errors.cost_mismatch)) && !isBalanced;

  const getFieldError = (field: keyof ICERProposal): string | undefined => {
    return touched[field] || errors[field] ? errors[field] : undefined;
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs space-y-2.5 sm:space-y-3" id="section-capex-estimates">
      {/* Section Header */}
      <div className="flex items-center justify-between pb-2 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <Calculator className="w-4 h-4 text-[#012964]" />
          <h3 className="font-bold text-slate-900 text-base sm:text-[17px] tracking-tight">
            Cost Breakdown
          </h3>
        </div>
        <span className="text-xs sm:text-[13px] font-semibold text-slate-500">
          Values in {isINR ? "INR (₹)" : "USD ($mm)"}
        </span>
      </div>

      {/* Section D CAPEX Mismatch Alert Banner */}
      {hasMismatch && (
        <div
          id="field-cost_mismatch"
          className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-900 text-xs sm:text-[13px] flex items-start sm:items-center justify-between gap-3 transition-all"
          role="alert"
        >
          <div className="flex items-start sm:items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5 sm:mt-0" />
            <span className="leading-snug">
              <strong className="font-semibold text-rose-950">CAPEX Breakdown Mismatch:</strong> Total Capex ({totalFormatted}) must equal Amount of CER ({cerAmountFormatted}).
            </span>
          </div>
          <span className="font-mono font-semibold text-rose-700 whitespace-nowrap bg-rose-100/80 px-2.5 py-0.5 rounded border border-rose-300/80 text-xs shrink-0">
            Difference: {diffFormatted}
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-3">
        {/* Engineering */}
        <div id="field-engineer">
          <label htmlFor="engineer" className="block font-semibold text-slate-800 text-sm font-semibold mb-1">
            Engineering
          </label>
          <input
            id="engineer"
            type="number"
            disabled={isReadOnly}
            min="0"
            step="any"
            value={formData.engineer === undefined || formData.engineer === null ? "" : formData.engineer}
            onChange={(e) => onChange("engineer", e.target.value === "" ? "" : Number(e.target.value))}
            onBlur={() => onBlur && onBlur("engineer")}
            className={`w-full h-10 px-3 py-1.5 rounded-lg transition-colors font-mono text-sm font-medium text-slate-900 focus:outline-none disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
              getFieldError("engineer")
                ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                : "bg-white border border-slate-200 hover:border-slate-300 focus:ring-1 focus:ring-[#012964]/20 focus:border-[#012964]"
            }`}
          />
          {getFieldError("engineer") && (
            <p className="mt-1 text-xs text-rose-600 flex items-center gap-1 font-medium" role="alert">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{getFieldError("engineer")}</span>
            </p>
          )}
        </div>

        {/* Surface Facilities */}
        <div id="field-s_fac">
          <label htmlFor="s_fac" className="block font-semibold text-slate-800 text-sm font-semibold mb-1">
            Surface Facilities
          </label>
          <input
            id="s_fac"
            type="number"
            disabled={isReadOnly}
            min="0"
            step="any"
            value={formData.s_fac === undefined || formData.s_fac === null ? "" : formData.s_fac}
            onChange={(e) => onChange("s_fac", e.target.value === "" ? "" : Number(e.target.value))}
            onBlur={() => onBlur && onBlur("s_fac")}
            className={`w-full h-10 px-3 py-1.5 rounded-lg transition-colors font-mono text-sm font-medium text-slate-900 focus:outline-none disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
              getFieldError("s_fac")
                ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                : "bg-white border border-slate-200 hover:border-slate-300 focus:ring-1 focus:ring-[#012964]/20 focus:border-[#012964]"
            }`}
          />
          {getFieldError("s_fac") && (
            <p className="mt-1 text-xs text-rose-600 flex items-center gap-1 font-medium" role="alert">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{getFieldError("s_fac")}</span>
            </p>
          )}
        </div>

        {/* Commissioning */}
        <div id="field-comis">
          <label htmlFor="comis" className="block font-semibold text-slate-800 text-sm font-semibold mb-1">
            Commissioning
          </label>
          <input
            id="comis"
            type="number"
            disabled={isReadOnly}
            min="0"
            step="any"
            value={formData.comis === undefined || formData.comis === null ? "" : formData.comis}
            onChange={(e) => onChange("comis", e.target.value === "" ? "" : Number(e.target.value))}
            onBlur={() => onBlur && onBlur("comis")}
            className={`w-full h-10 px-3 py-1.5 rounded-lg transition-colors font-mono text-sm font-medium text-slate-900 focus:outline-none disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
              getFieldError("comis")
                ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                : "bg-white border border-slate-200 hover:border-slate-300 focus:ring-1 focus:ring-[#012964]/20 focus:border-[#012964]"
            }`}
          />
          {getFieldError("comis") && (
            <p className="mt-1 text-xs text-rose-600 flex items-center gap-1 font-medium" role="alert">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{getFieldError("comis")}</span>
            </p>
          )}
        </div>

        {/* Wells */}
        <div id="field-wells">
          <label htmlFor="wells" className="block font-semibold text-slate-800 text-sm font-semibold mb-1">
            Wells
          </label>
          <input
            id="wells"
            type="number"
            disabled={isReadOnly}
            min="0"
            step="any"
            value={
              formData.wells !== undefined && formData.wells !== null
                ? formData.wells
                : (formData as any).wellsCost !== undefined && (formData as any).wellsCost !== null
                ? (formData as any).wellsCost
                : formData.preop === undefined || formData.preop === null
                ? ""
                : formData.preop
            }
            onChange={(e) => {
              const val = e.target.value === "" ? "" : Number(e.target.value);
              onChange("wells", val);
              onChange("preop", val);
            }}
            onBlur={() => onBlur && onBlur("wells")}
            className={`w-full h-10 px-3 py-1.5 rounded-lg transition-colors font-mono text-sm font-medium text-slate-900 focus:outline-none disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
              getFieldError("wells") || getFieldError("preop")
                ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                : "bg-white border border-slate-200 hover:border-slate-300 focus:ring-1 focus:ring-[#012964]/20 focus:border-[#012964]"
            }`}
          />
          {(getFieldError("wells") || getFieldError("preop")) && (
            <p className="mt-1 text-xs text-rose-600 flex items-center gap-1 font-medium" role="alert">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{getFieldError("wells") || getFieldError("preop")}</span>
            </p>
          )}
        </div>

        {/* Others */}
        <div id="field-others">
          <label htmlFor="others" className="block font-semibold text-slate-800 text-sm font-semibold mb-1">
            Others
          </label>
          <input
            id="others"
            type="number"
            disabled={isReadOnly}
            min="0"
            step="any"
            value={formData.others === undefined || formData.others === null ? "" : formData.others}
            onChange={(e) => onChange("others", e.target.value === "" ? "" : Number(e.target.value))}
            onBlur={() => onBlur && onBlur("others")}
            className={`w-full h-10 px-3 py-1.5 rounded-lg transition-colors font-mono text-sm font-medium text-slate-900 focus:outline-none disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
              getFieldError("others")
                ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                : "bg-white border border-slate-200 hover:border-slate-300 focus:ring-1 focus:ring-[#012964]/20 focus:border-[#012964]"
            }`}
          />
          {getFieldError("others") && (
            <p className="mt-1 text-xs text-rose-600 flex items-center gap-1 font-medium" role="alert">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{getFieldError("others")}</span>
            </p>
          )}
        </div>

        {/* Total Capex — Read-Only Calculated Summary Value */}
        <div id="field-total">
          <label className="block font-semibold text-slate-800 text-sm font-semibold mb-1">
            Total Capex
          </label>
          <div
            className={`w-full h-10 px-3 py-1.5 rounded-lg border flex items-center justify-between transition-colors ${
              hasMismatch
                ? "bg-rose-50/20 border-rose-300"
                : "bg-slate-50 border-slate-200"
            }`}
          >
            <span className="font-mono font-bold text-slate-900 text-sm">
              {currSymbol}{computedTotal.toLocaleString()}{currUnit}
            </span>
            <span
              className={`text-xs font-medium ${
                hasMismatch
                  ? "text-rose-600 font-semibold font-mono"
                  : "text-slate-400"
              }`}
            >
              {hasMismatch ? `Diff: ${diffFormatted}` : "Calculated sum"}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
