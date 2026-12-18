# Proof-of-Kill certificate b79094ba6ceb19a3dfe7107ac2964ff13d2367733536bdf3d65a3b1af87c4ac4

Final: SonarQube OK at `8f79e45f05f9b556fd89c5ae1f08a808b84ff6b5`; the external record is not authenticated by the certificate id, and the final candidate commit counts only when REPRODUCED confirms that its tree equals the base commit plus the archived patch.

Campaign `gs-official-20261218`, item `wi_8a63dc648dc3f429`, class `org.apache.commons.validator.routines.ISINValidator`, method `checkCode`.
Target https://github.com/Farhan7-tech/commons-validator (upstream https://github.com/apache/commons-validator), base commit `75d197070fe8e640b02518065ca4d2ee997df575`, final candidate commit `8f79e45f05f9b556fd89c5ae1f08a808b84ff6b5`, production tree `2ae10537f359670918b2992f60251603db4e3de6`.

## What this certificate shows

The test file `src/test/java/org/apache/commons/validator/routines/ISINValidatorGraveyardTest.java` (sha256 `ff65d73611b71e76ca0a39d4512adfae6bfc1164cb77c6eb1424e747d8d391a0`) was added on top of unmodified production code.
It passed on all 3 original runs and the full suite, and with it PIT reports the 3 mutation(s) below as KILLED by a named test, where the original tests left them alive or uncovered.
Each claimed mutation is a specific, deliberate change to the compiled production code that the old tests did not notice. The new test notices it.

## What it does not show

- It does not show the production code is correct in general; it shows these specific behaviours are now checked.
- The audit below is a language model's judgement (label llm-judgement), recorded once. A matching quote proves the text exists in the pinned source; whether it supports the expected value is an opinion, and replaying the certificate re-checks the quotes but does not re-run the model.
- A surviving mutation is a test-coverage finding, not a confirmed defect.
- The external block is recorded text, not authenticated by the certificate id.

## Claimed mutations

- `0359024674` in `org.apache.commons.validator.routines.ISINValidator.checkCode(Ljava/lang/String;)Z`, line 451, `org.pitest.mutationtest.engine.gregor.mutators.ConditionalsBoundaryMutator`
  - change: changed conditional boundary
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testFirstSpecialCodeAAIsAcceptedWhenCheckingCountry()]`
- `b192f9ce02` in `org.apache.commons.validator.routines.ISINValidator.checkCode(Ljava/lang/String;)Z`, line 451, `org.pitest.mutationtest.engine.gregor.mutators.RemoveConditionalMutator_ORDER_ELSE`
  - change: removed conditional - replaced comparison check with false
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testUnknownCountryCodeWithValidCheckDigitIsRejectedWhenCheckingCountry()]`
- `157be33454` in `org.apache.commons.validator.routines.ISINValidator.checkCode(Ljava/lang/String;)Z`, line 451, `org.pitest.mutationtest.engine.gregor.mutators.returns.BooleanTrueReturnValsMutator`
  - change: replaced boolean return with true for org/apache/commons/validator/routines/ISINValidator::checkCode
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testUnknownCountryCodeWithValidCheckDigitIsRejectedWhenCheckingCountry()]`

## Additional kills

Other baseline survivors of `org.apache.commons.validator.routines.ISINValidator`, outside the cluster, that the same test also kills. They are checked like the claimed ones (archived PIT report and reproduction).
- `3ef2e8f42f` in `org.apache.commons.validator.routines.ISINValidator.validate(Ljava/lang/String;)Ljava/lang/Object;`, line 474, `org.pitest.mutationtest.engine.gregor.mutators.RemoveConditionalMutator_EQUAL_ELSE`
  - change: removed conditional - replaced equality check with false
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testUnknownCountryCodeWithValidCheckDigitIsRejectedWhenCheckingCountry()]`
- `5fca4cea23` in `org.apache.commons.validator.routines.ISINValidator.validate(Ljava/lang/String;)Ljava/lang/Object;`, line 474, `org.pitest.mutationtest.engine.gregor.mutators.RemoveConditionalMutator_EQUAL_ELSE`
  - change: removed conditional - replaced equality check with false
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testUnknownCountryCodeWithValidCheckDigitIsRejectedWhenCheckingCountry()]`
- `727a9bcf8b` in `org.apache.commons.validator.routines.ISINValidator.getInstance(Z)Lorg/apache/commons/validator/routines/ISINValidator;`, line 438, `org.pitest.mutationtest.engine.gregor.mutators.RemoveConditionalMutator_EQUAL_ELSE`
  - change: removed conditional - replaced equality check with false
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testUnknownCountryCodeWithValidCheckDigitIsRejectedWhenCheckingCountry()]`
- `88708a4426` in `org.apache.commons.validator.routines.ISINValidator.getInstance(Z)Lorg/apache/commons/validator/routines/ISINValidator;`, line 438, `org.pitest.mutationtest.engine.gregor.mutators.returns.NullReturnValsMutator`
  - change: replaced return value with null for org/apache/commons/validator/routines/ISINValidator::getInstance
  - without the new test: SURVIVED; with it: KILLED
  - killing tests: `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testFirstSpecialCodeAAIsAcceptedWhenCheckingCountry()]`, `org.apache.commons.validator.routines.ISINValidatorGraveyardTest.[engine:junit-jupiter]/[class:org.apache.commons.validator.routines.ISINValidatorGraveyardTest]/[method:testUnknownCountryCodeWithValidCheckDigitIsRejectedWhenCheckingCountry()]`

## Remaining mutations of the cluster

- `c664437c74` in `org.apache.commons.validator.routines.ISINValidator.checkCode(Ljava/lang/String;)Z`, line 451, `org.pitest.mutationtest.engine.gregor.mutators.ConditionalsBoundaryMutator`
  - change: changed conditional boundary
  - without the new test: SURVIVED; with it: SURVIVED
  - killing tests: none

## Runs

- original run 1: 2 run, 0 failures, 0 errors, 0 skipped
- original run 2: 2 run, 0 failures, 0 errors, 0 skipped
- original run 3: 2 run, 0 failures, 0 errors, 0 skipped
- full suite: 3301 run, 0 failures, 0 errors, 3 skipped, exit code 0

## Verifier

Image `sha256:cbe2972f3778ab91459f9c653e70f31e3d7fbfbeb3d32e51346779af46a4ad4c` on base `sha256:193ed19a4806b4bbad65b2e8a2a9bbf901b6e216eb0d5761c70c2c4537cd53d7`; Dockerfile sha256 `669ee0ec9e663b8e24d25d50ead6c14f5af2cc82709eda5d39f07acb07ad778e`, job sha256 `cd8f009bbf1896331bd38807488a77dff845f6696f6c7eefc144c1634711cb40`.
JDK openjdk version "21.0.7" 2025-04-15 LTS, Maven Apache Maven 3.9.10 (5f519b97e944483d878815739f519b2eade0a91d), PIT 1.31.0, junit plugin 1.2.3, mutators `DEFAULTS`, commons-text 1.14.0, commons-lang3 3.18.0.
Commands:
- `run --name gs-verify-original --rm -i --entrypoint bash --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 3000m --memory-swap 3000m --cpus 2 --user 10001 --tmpfs /work:rw,exec,size=1500m,uid=10001,mode=0700 --tmpfs /tmp:rw,exec,size=64m -e HOME=/work/tmp sha256:cbe2972f3778ab91459f9c653e70f31e3d7fbfbeb3d32e51346779af46a4ad4c /opt/verifier/job.sh original ISINValidatorGraveyardTest`
- `run --name gs-verify-suite --rm -i --entrypoint bash --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 3000m --memory-swap 3000m --cpus 2 --user 10001 --tmpfs /work:rw,exec,size=1500m,uid=10001,mode=0700 --tmpfs /tmp:rw,exec,size=64m -e HOME=/work/tmp sha256:cbe2972f3778ab91459f9c653e70f31e3d7fbfbeb3d32e51346779af46a4ad4c /opt/verifier/job.sh suite`
- `run --name gs-verify-pit --rm -i --entrypoint bash --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 3000m --memory-swap 3000m --cpus 2 --user 10001 --tmpfs /work:rw,exec,size=1500m,uid=10001,mode=0700 --tmpfs /tmp:rw,exec,size=64m -e HOME=/work/tmp sha256:cbe2972f3778ab91459f9c653e70f31e3d7fbfbeb3d32e51346779af46a4ad4c /opt/verifier/job.sh pit org.apache.commons.validator.routines.ISINValidator`

## Audit (llm-judgement, model `claude-opus-5-5`)

Overall: SUPPORTED.
- `A1` (test line 37): `assertTrue(ISINValidator.getInstance(false).isValid(code), "valid without country check")`
  - expected value: `An ISIN 'AB000000000' plus its correctly computed check digit is valid when the country code is not checked.`
  - judgement: SUPPORTED. The code has two letters, nine alphanumeric characters and a check digit that the test computes with ISINCheckDigit. Without the country check, only the structure and the check digit matter, so the code is valid.
  - unsourced facts: none
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `class Javadoc`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `ISINs consist of two alphabetic characters,`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `ISIN_VALIDATOR_FALSE Javadoc`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `ISIN Code Validator (no countryCode check)`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `getInstance Javadoc`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `@param checkCountryCode whether to check the country-code prefix or not`
- `A2` (test line 38): `assertFalse(ISINValidator.getInstance(true).isValid(code), "unknown country code must be rejected")`
  - expected value: `The same AB-prefixed ISIN is rejected when the country code is checked, because AB is not an assigned code.`
  - judgement: SUPPORTED. ISO 3166-1 lists AB as unassigned, and the accepted codes exclude unassigned elements, so the country check rejects it. The check digit is computed correctly, so the rejection comes only from the country code. Note: by my hand Luhn calculation, the existing test's AB0000000006 has a wrong check digit (it should be 5), so that test also fails on its check digit; the candidate avoids this.
  - unsourced facts: none
  - quote from specification `https://en.wikipedia.org/w/index.php?title=ISO_3166-1_alpha-2&oldid=1389478937` at `Decoding table, line 38`, revision `1389478937`, sha256 `e430bcf871152606287188ee99a03d64ac0c5d1a96ec043fb643f8d7f72ede44`: `title="unassigned" AB`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `SPECIALS Javadoc`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `All codes from ISO 3166-1 alpha-2 except unassigned code elements.`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `class Javadoc`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `which are the ISO 3166-1 alpha-2 code for the issuing country`
  - quote from established-test `src/test/java/org/apache/commons/validator/routines/ISINValidatorTest.java` at `invalidFormatTrue`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `f6479c31a017de13d419f2f905edff431022102c64ca9990bff38f0c1727989f`: `"AB0000000006", // Invalid country code`
- `A3` (test line 47): `assertTrue(ISINValidator.getInstance(true).isValid(code))`
  - expected value: `An AA-prefixed ISIN with a correct check digit is accepted when the country code is checked.`
  - judgement: SUPPORTED. AA is user-assigned, not unassigned, so the documented set of accepted codes includes it. The existing tests also accept other user-assigned prefixes (XA, XB, QS, QT, QW) when the country is checked. The check digit is computed by the test.
  - unsourced facts: none
  - quote from specification `https://en.wikipedia.org/w/index.php?title=ISO_3166-1_alpha-2&oldid=1389478937` at `User-assigned code elements, line 338`, revision `1389478937`, sha256 `e430bcf871152606287188ee99a03d64ac0c5d1a96ec043fb643f8d7f72ede44`: `The following alpha-2 codes can be user-assigned: AA, QM to QZ, XA to XZ, and ZZ.`
  - quote from javadoc `src/main/java/org/apache/commons/validator/routines/ISINValidator.java` at `SPECIALS Javadoc`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`: `All codes from ISO 3166-1 alpha-2 except unassigned code elements.`
  - quote from established-test `src/test/java/org/apache/commons/validator/routines/ISINValidatorTest.java` at `validFormat`, revision `75d197070fe8e640b02518065ca4d2ee997df575`, sha256 `f6479c31a017de13d419f2f905edff431022102c64ca9990bff38f0c1727989f`: `"XB0000000008",`

## Tirion and cost

Writer session `sess_8ee9b1064a0d7a3e`, served model(s): `claude-sonnet-5-5`.
- triager: 1 call(s), USD 0.102802
- writer: 1 call(s), USD 0.058743
- auditor: 1 call(s), USD 0.183601

## External

External verification (SonarQube), recorded, not covered by the certificate id:
- project `Farhan7-tech_commons-validator`, pull request 8, analysis `2026-12-18T19:45:17+0000`
- analysed head `8f79e45f05f9b556fd89c5ae1f08a808b84ff6b5` (matches the final candidate commit)
- quality gate status `OK`, checked 2026-12-18T19:46:09.181Z, https://sonarcloud.io/dashboard?id=Farhan7-tech_commons-validator&pullRequest=8

## Replay

Run `scripts/verify-certificate.sh <this directory name>`. It prints three separate results: INTEGRITY (hashes and archived evidence), REPRODUCED (rebuild and rerun in the verifier) and EXTERNAL (the recorded SonarQube result). A hash match alone never counts as reproduced.

## Artifacts

- `artifacts/Dockerfile` sha256 `669ee0ec9e663b8e24d25d50ead6c14f5af2cc82709eda5d39f07acb07ad778e`
- `artifacts/audit.json` sha256 `a78c4574868868a180bd4dcea01d05c869f404e3e472a1008006df0e7b21273d`
- `artifacts/baseline-class.json` sha256 `fa35bdeb998d5e19884dcca0e1d0102b5b2aaaa376845d68e522e32228e246b7`
- `artifacts/candidate-test.java` sha256 `ff65d73611b71e76ca0a39d4512adfae6bfc1164cb77c6eb1424e747d8d391a0`
- `artifacts/candidate.patch` sha256 `2f663c7d17371f797637c043645530e85ddd30903fc733142d98fa0e71dfc54d`
- `artifacts/job.sh` sha256 `cd8f009bbf1896331bd38807488a77dff845f6696f6c7eefc144c1634711cb40`
- `artifacts/sources/source-1.txt` sha256 `d8ffcff912f74d64640fc607359482ed7150de646ce6e3b5e3c152d1a88a7d83`
- `artifacts/sources/source-2.txt` sha256 `e430bcf871152606287188ee99a03d64ac0c5d1a96ec043fb643f8d7f72ede44`
- `artifacts/sources/source-3.txt` sha256 `f6479c31a017de13d419f2f905edff431022102c64ca9990bff38f0c1727989f`
- `artifacts/surefire/original-1.txt` sha256 `4b0dcf98755dc6cb305320f6de644280976debc6334d2c36e00541db2bc56275`
- `artifacts/surefire/original-2.txt` sha256 `4b0dcf98755dc6cb305320f6de644280976debc6334d2c36e00541db2bc56275`
- `artifacts/surefire/original-3.txt` sha256 `4b0dcf98755dc6cb305320f6de644280976debc6334d2c36e00541db2bc56275`
- `artifacts/surefire/suite.txt` sha256 `2110a04e812cb5ea9138a19fe0b611ca2f063eded1f23c59428fa4933bc6d889`
- `artifacts/verification-pit.xml` sha256 `82302325cac08c1d77f2b21009b79ea0857c164ce2b1c0b11da54ac1bc290076`
