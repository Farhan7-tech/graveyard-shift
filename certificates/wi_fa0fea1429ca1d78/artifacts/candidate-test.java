/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *      https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
package org.apache.commons.validator.routines;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

/**
 * Additional country code tests for {@link ISINValidator}.
 */
class ISINValidatorGraveyardTest {

    private static final ISINValidator VALIDATOR_TRUE = ISINValidator.getInstance(true);

    private static final ISINValidator VALIDATOR_FALSE = ISINValidator.getInstance(false);

    // Contract: class Javadoc of ISINValidator says the prefix is "the ISO 3166-1 alpha-2 code for the
    // issuing country", and the ISIN_VALIDATOR_TRUE Javadoc says it does a countryCode check. AB is not
    // in the ISO 3166-1 alpha-2 list (the list goes AA, AC, AD, ...). The ISIN check digit is computed
    // from the ISIN standard's Luhn rule (A=10, B=11 -> 1011 000000000 -> check digit 5), so only the
    // country check can reject it; without the country check the format is valid.
    @Test
    void testUnlistedCountryWithCorrectCheckDigitIsRejected() {
        assertTrue(VALIDATOR_FALSE.isValid("AB0000000005"), "check digit must be correct");
        assertFalse(VALIDATOR_TRUE.isValid("AB0000000005"));
    }

    // Contract: Javadoc of ISINValidator.CCODES/class says the prefix must be an ISO 3166-1 alpha-2 code;
    // AD (Andorra) is an assigned ISO 3166-1 alpha-2 code and is the first one alphabetically.
    // Check digit by the ISIN Luhn rule: A=10, D=13 -> 1013 000000000 -> check digit 3.
    @Test
    void testFirstAlphabeticalIsoCountryAdIsAccepted() {
        assertTrue(VALIDATOR_TRUE.isValid("AD0000000003"));
    }

    // Contract: Javadoc of ISINValidator.SPECIALS: "All codes from ISO 3166-1 alpha-2 except unassigned
    // code elements." AA is the first element of that list, so it must be accepted with country checking.
    // Check digit by the ISIN Luhn rule: A=10, A=10 -> 1010 000000000 -> check digit 6.
    @Test
    void testFirstSpecialCodeAaIsAccepted() {
        assertTrue(VALIDATOR_FALSE.isValid("AA0000000006"), "check digit must be correct");
        assertTrue(VALIDATOR_TRUE.isValid("AA0000000006"));
    }

}
