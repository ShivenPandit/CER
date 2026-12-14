import React, { useEffect, useMemo } from "react";
import { BarChart2, AlertCircle, Calendar } from "lucide-react";
import { ICERProposal } from "../../models/CERModel";
import { FormErrors } from "../../utils/cerValidation";
import {
  getCurrentFiscalYearPhasingLabels,
  getPhasingLabelsFromFyString,
  getSelectableFiscalYearOptions,
  parseFyStartYear,
  resolveNormalizedPhasingLabels,
} from "../../utils/dateUtils";

interface IPhasingSectionProps {
  formData: ICERProposal;
  onChange: (field: keyof ICERProposal, value: any) => void;
  onBlur?: (field: keyof ICERProposal) => void;
  errors?: FormErrors;
  touched?: Record<string, boolean>;
  isReadOnly?: boolean;
}

/**
 * What: Section C Expenditure Phasing & Production impact table dynamically labeled for the active Indian Fiscal Year (`Till Mar`, `FY`, `Beyond FY`).
 * Why: Standardizes multi-period Production, CAPEX, and OPEX phasing inputs and highlights mismatches vs Amount of CER.
 * When: Rendered inside `CreateCERView` and `ChangeCERView`.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-26 13:24 IST
 */
export const PhasingSection: React.FC<IPhasingSectionProps> = ({
  formData,
  onChange,
  onBlur,
  errors = {},
  touched = {},
  isReadOnly = false,
}) => {
  // Dynamic period labels auto-aligned with Indian Fiscal Year (Apr 1 - Mar 31)
  const defaultPhasing = getCurrentFiscalYearPhasingLabels();
  const normalizedLabels = resolveNormalizedPhasingLabels(formData);
  const period1Label = normalizedLabels.ph_till_label;
  const period2Label = normalizedLabels.ph_fy_label;
  const period3Label = normalizedLabels.ph_beyond_label;

  const fiscalYearOptions = useMemo(
    () => getSelectableFiscalYearOptions(new Date(), formData.ph_fy_label || defaultPhasing.ph_fy_label),
    [formData.ph_fy_label, defaultPhasing.ph_fy_label]
  );

  const selectedFyOption = useMemo(() => {
    const selectedStartYear = parseFyStartYear(formData.ph_fy_label || period2Label);
    const matched = fiscalYearOptions.find((opt) => parseFyStartYear(opt.phFyLabel) === selectedStartYear);
    if (matched) return matched.phFyLabel;
    return defaultPhasing.ph_fy_label;
  }, [fiscalYearOptions, formData.ph_fy_label, period2Label, defaultPhasing.ph_fy_label]);

  const handleFiscalYearChange = (nextPhFyLabel: string) => {
    if (isReadOnly) return;
    const nextLabels = getPhasingLabelsFromFyString(nextPhFyLabel);
    onChange("ph_till_label", nextLabels.ph_till_label);
    onChange("ph_fy_label", nextLabels.ph_fy_label);
    onChange("ph_beyond_label", nextLabels.ph_beyond_label);
  };

  const capexTill = Number(formData.capex_till || 0);
  const capexFy = Number(formData.capex_fy || 0);
  const capexBeyond = Number(formData.capex_beyond || 0);
  const capexTotal = Math.round((capexTill + capexFy + capexBeyond) * 10000) / 10000;

  // Auto-fetch total Capex ($mm) into Amount of CER
  useEffect(() => {
    if (!isReadOnly && Math.abs(capexTotal - Number(formData.amount || 0)) > 0.0001) {
      onChange("amount", capexTotal > 0 ? capexTotal : ("" as any));
    }
  }, [capexTotal, formData.amount, isReadOnly, onChange]);

  const getCellError = (field: keyof ICERProposal): boolean => {
    return !!errors[field] || (field.startsWith("capex_") && !!errors.amount && capexTotal <= 0);
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs space-y-2.5 sm:space-y-3" id="section-phasing">
      {/* Section Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <BarChart2 className="w-4 h-4 text-[#012964]" />
          <h3 className="font-bold text-slate-900 text-base sm:text-[17px] tracking-tight">
            Expenditure Phasing
          </h3>
        </div>
        <div className="flex items-center gap-2">
          <label
            htmlFor="cer-phasing-fy-select"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600"
          >
            <Calendar className="w-3.5 h-3.5 text-[#012964]" />
            <span>Financial Year:</span>
          </label>
          <select
            id="cer-phasing-fy-select"
            aria-label="Financial Year"
            disabled={isReadOnly}
            value={selectedFyOption}
            onChange={(e) => handleFiscalYearChange(e.target.value)}
            className="h-8 px-2.5 py-1 rounded-lg text-xs sm:text-[13px] font-semibold text-[#012964] bg-slate-50 hover:bg-slate-100 border border-slate-300 focus:outline-none focus:ring-2 focus:ring-[#012964]/20 focus:border-[#012964] transition-colors cursor-pointer disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
          >
            {fiscalYearOptions.map((opt) => (
              <option key={opt.phFyLabel} value={opt.phFyLabel}>
                {opt.displayLabel}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Compact Inline Validation Message (Displayed only when relevant) */}
      {errors.amount && (
        <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs sm:text-[13px] flex items-center gap-2">
          <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
          <span>{errors.amount}</span>
        </div>
      )}

      {/* Phasing Matrix Table */}
      <div className="overflow-x-auto -mx-1 sm:mx-0">
        <table className="w-full text-left border-collapse min-w-[560px]">
          <thead>
            <tr className="border-b border-slate-200 text-slate-700 text-xs sm:text-[13px] font-bold uppercase tracking-wider bg-slate-100/80">
              <th className="py-2.5 px-3 w-48">Expenditure Stream</th>
              <th className="py-2.5 px-3 text-right">{period1Label}</th>
              <th className="py-2.5 px-3 text-right">{period2Label}</th>
              <th className="py-2.5 px-3 text-right">{period3Label}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {/* Production (in mmbbls) */}
            <tr className="hover:bg-slate-50/40">
              <td className="py-1.5 px-2.5 text-[13px] font-medium text-slate-800">
                Production (in mmbbls)
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.prod_till === undefined || formData.prod_till === null ? "" : formData.prod_till}
                  onChange={(e) => onChange("prod_till", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("prod_till")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("prod_till")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.prod_fy === undefined || formData.prod_fy === null ? "" : formData.prod_fy}
                  onChange={(e) => onChange("prod_fy", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("prod_fy")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("prod_fy")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.prod_beyond === undefined || formData.prod_beyond === null ? "" : formData.prod_beyond}
                  onChange={(e) => onChange("prod_beyond", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("prod_beyond")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("prod_beyond")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
            </tr>

            {/* Capex ($mm) - Mandatory */}
            <tr className="hover:bg-slate-50/40">
              <td className="py-1.5 px-2.5 text-[13px] font-semibold text-slate-800">
                <span>Capex ($mm)</span> <span className="text-rose-500 font-bold">*</span>
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.capex_till === undefined || formData.capex_till === null ? "" : formData.capex_till}
                  onChange={(e) => onChange("capex_till", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("capex_till")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("capex_till")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.capex_fy === undefined || formData.capex_fy === null ? "" : formData.capex_fy}
                  onChange={(e) => onChange("capex_fy", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("capex_fy")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("capex_fy")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.capex_beyond === undefined || formData.capex_beyond === null ? "" : formData.capex_beyond}
                  onChange={(e) => onChange("capex_beyond", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("capex_beyond")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("capex_beyond")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
            </tr>

            {/* Opex ($mm) */}
            <tr className="hover:bg-slate-50/40">
              <td className="py-1.5 px-2.5 text-[13px] font-medium text-slate-800">
                Opex ($mm)
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.opex_till === undefined || formData.opex_till === null ? "" : formData.opex_till}
                  onChange={(e) => onChange("opex_till", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("opex_till")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("opex_till")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.opex_fy === undefined || formData.opex_fy === null ? "" : formData.opex_fy}
                  onChange={(e) => onChange("opex_fy", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("opex_fy")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("opex_fy")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
              <td className="py-1.5 px-2.5 text-right">
                <input
                  type="number"
                  disabled={isReadOnly}
                  min="0"
                  step="any"
                  value={formData.opex_beyond === undefined || formData.opex_beyond === null ? "" : formData.opex_beyond}
                  onChange={(e) => onChange("opex_beyond", e.target.value === "" ? "" : Number(e.target.value))}
                  onBlur={() => onBlur && onBlur("opex_beyond")}
                  className={`w-28 sm:w-32 h-8 px-2.5 py-1 rounded-md text-right font-mono text-[13px] font-medium text-slate-900 focus:outline-none transition-colors disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed ${
                    getCellError("opex_beyond")
                      ? "bg-rose-50/20 border border-rose-300 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : "bg-white border border-slate-200 hover:border-slate-300 focus:border-[#012964] focus:ring-1 focus:ring-[#012964]/20"
                  }`}
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
};
