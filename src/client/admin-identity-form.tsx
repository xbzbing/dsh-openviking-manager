import { useEffect, useState } from "react";

/** Account/user pair form shared by the recovery tabs: typing the pair, or
 * picking an existing account once the list was loaded. */
export interface AdminIdentityFormProps {
  title: string;
  submit: string;
  accountLabel: string;
  userLabel: string;
  disabled: boolean;
  defaultAccount?: string;
  defaultUser?: string;
  danger?: boolean;
  hint?: string;
  accountOptions?: string[];
  chooseAccountLabel?: string;
  noAccountsLabel?: string;
  loadAccountsLabel?: string;
  onLoadAccounts?: () => void;
  onSubmit: (accountId: string, userId: string) => void;
}

export function AdminIdentityForm(props: AdminIdentityFormProps) {
  const [accountId, setAccountId] = useState(props.defaultAccount ?? "");
  const [userId, setUserId] = useState(props.defaultUser ?? "");
  useEffect(() => { setAccountId(props.defaultAccount ?? ""); }, [props.defaultAccount]);
  useEffect(() => { setUserId(props.defaultUser ?? ""); }, [props.defaultUser]);
  // Picking from existing accounts is only possible once they were listed; the
  // account must already exist, so there is nothing to create until then.
  const accountsMissing = props.accountOptions !== undefined && props.accountOptions.length === 0;
  return <form className="ovm-adminForm" onSubmit={(event) => { event.preventDefault(); props.onSubmit(accountId, userId); }}>
    <h3>{props.title}</h3>
    {props.hint === undefined ? null : <p className="ovm-hint">{props.hint}</p>}
    {props.accountOptions === undefined
      ? <label>{props.accountLabel}<input required value={accountId} onChange={(event) => setAccountId(event.target.value)} /></label>
      : accountsMissing
        ? <>
          <p className="ovm-hint">{props.noAccountsLabel}</p>
          <button type="button" className="ovm-secondary" disabled={props.disabled} onClick={() => props.onLoadAccounts?.()}>{props.loadAccountsLabel}</button>
        </>
        : <label>{props.accountLabel}<select required value={accountId} onChange={(event) => setAccountId(event.target.value)}><option value="">{props.chooseAccountLabel}</option>{props.accountOptions.map((account) => <option key={account} value={account}>{account}</option>)}</select></label>}
    <label>{props.userLabel}<input required value={userId} onChange={(event) => setUserId(event.target.value)} /></label>
    <button type="submit" className={props.danger ? "ovm-danger" : ""} disabled={props.disabled || accountsMissing}>{props.submit}</button>
  </form>;
}
