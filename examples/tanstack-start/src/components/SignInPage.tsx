import { type FormEvent, useRef, useState } from "react";
import { authClient } from "../client/auth-client.ts";
import type { ScopeSession } from "../client/scope-session.ts";
import { PEOPLE, type Person } from "../shared/people.ts";

export function SignInPage(props: { readonly session: ScopeSession }) {
	const [person, setPerson] = useState<Person>("alice");
	const [problem, setProblem] = useState<string>();
	const [busy, setBusy] = useState(false);
	const password = useRef<HTMLInputElement>(null);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setProblem(undefined);
		try {
			const { error } = await authClient.signIn.email({
				email: PEOPLE[person].email,
				password: password.current?.value ?? "",
			});
			if (error === null) return await props.session.change();
			setProblem("That password isn’t right. The seed command printed it.");
		} catch {
			setProblem("The server didn’t answer. Check that it is running, then try again.");
		} finally {
			setBusy(false);
		}
		password.current?.focus();
	};

	return (
		<main className="sign-in">
			<h1>Shared documents</h1>
			<p>
				Two organizations each keep a document called <code>launch-plan</code>. Sign in as different
				people to see what each of them can open.
			</p>
			<form onSubmit={(event) => void submit(event)}>
				<fieldset>
					<legend>Sign in as</legend>
					{(Object.keys(PEOPLE) as Person[]).map((key) => (
						<label key={key} className="person">
							<input
								type="radio"
								name="person"
								value={key}
								checked={person === key}
								onChange={() => setPerson(key)}
							/>
							<span>
								{PEOPLE[key].name}
								<small>{PEOPLE[key].note}</small>
							</span>
						</label>
					))}
				</fieldset>
				{/* Password managers need the account beside the password. */}
				<input
					type="email"
					name="email"
					autoComplete="username"
					value={PEOPLE[person].email}
					readOnly
					hidden
				/>
				<label className="field">
					Password
					<input
						ref={password}
						type="password"
						name="password"
						autoComplete="current-password"
						aria-describedby="password-help"
						aria-invalid={problem !== undefined}
						required
					/>
				</label>
				<p id="password-help" className="help">
					Everyone has the same one. <code>bun run seed</code> printed it.
				</p>
				<p role="alert" className="problem">
					{problem}
				</p>
				<button type="submit" className="primary" aria-disabled={busy}>
					{busy ? "Signing in…" : "Sign in"}
				</button>
			</form>
		</main>
	);
}
